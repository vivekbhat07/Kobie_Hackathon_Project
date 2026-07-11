import { Octokit } from '@octokit/rest';
import config from '../config/env.js';

const enabled = Boolean(config.github.token);
const octokit = enabled ? new Octokit({ auth: config.github.token }) : null;

export function isGitEnabled() {
  return enabled;
}

// Full path of an alert file inside the repo, e.g. apps/alerts/my-alert.yaml
export function alertFilePath(fileName) {
  return `${config.github.alertsDir}/${fileName}`;
}

async function getFile(path) {
  try {
    const { data } = await octokit.repos.getContent({
      owner: config.github.owner,
      repo: config.github.repo,
      path,
      ref: config.github.branch,
    });
    if (Array.isArray(data)) return null;
    return {
      sha: data.sha,
      content: Buffer.from(data.content, 'base64').toString('utf8'),
    };
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

async function getFileSha(path) {
  const file = await getFile(path);
  return file ? file.sha : null;
}

// Path of the kustomization.yaml that lists the alert files.
function kustomizationPath() {
  return `${config.github.alertsDir}/kustomization.yaml`;
}

const KUSTOMIZATION_HEADER =
  'apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\n';

// Parse the `resources:` list out of a kustomization.yaml body.
function parseResources(body) {
  const resources = [];
  let inResources = false;
  for (const rawLine of body.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (/^resources:\s*$/.test(line)) {
      inResources = true;
      continue;
    }
    if (inResources) {
      const m = line.match(/^\s*-\s+(.+?)\s*$/);
      if (m) {
        resources.push(m[1]);
        continue;
      }
      // A non-list, non-blank line ends the resources block.
      if (line.trim() !== '') inResources = false;
    }
  }
  return resources;
}

// Render a kustomization.yaml body from a sorted list of resource file names.
function renderKustomization(resources) {
  const unique = Array.from(new Set(resources)).sort();
  const lines = unique.map((r) => `  - ${r}`).join('\n');
  return `${KUSTOMIZATION_HEADER}\nresources:\n${lines}${lines ? '\n' : ''}`;
}

/**
 * Add or remove a file name in the alerts kustomization.yaml and commit it.
 * `action` is 'add' or 'remove'. Safe to call repeatedly (idempotent).
 */
async function syncKustomization(fileName, action, message) {
  if (!enabled) return;

  const path = kustomizationPath();
  const existing = await getFile(path);
  const resources = existing ? parseResources(existing.content) : [];

  const has = resources.includes(fileName);
  if (action === 'add' && has) return; // nothing to do
  if (action === 'remove' && !has) return;

  const next =
    action === 'add'
      ? [...resources, fileName]
      : resources.filter((r) => r !== fileName);

  const body = renderKustomization(next);

  await octokit.repos.createOrUpdateFileContents({
    owner: config.github.owner,
    repo: config.github.repo,
    path,
    branch: config.github.branch,
    message,
    content: Buffer.from(body, 'utf8').toString('base64'),
    ...(existing ? { sha: existing.sha } : {}),
  });
}

/**
 * Create or update a YAML file in the GitOps repo.
 * Returns the path that was written.
 */
export async function commitFile(path, content, message) {
  if (!enabled) {
    console.warn(`[git] GITHUB_TOKEN not set — skipping commit of ${path}`);
    return path;
  }

  const sha = await getFileSha(path);

  await octokit.repos.createOrUpdateFileContents({
    owner: config.github.owner,
    repo: config.github.repo,
    path,
    branch: config.github.branch,
    message,
    content: Buffer.from(content, 'utf8').toString('base64'),
    ...(sha ? { sha } : {}),
  });

  const fileName = maybeAlertFileName(path);
  if (fileName) {
    await syncKustomization(
      fileName,
      'add',
      `chore(alerts): add ${fileName} to kustomization`
    );
  }

  return path;
}

// Returns the bare file name if `path` is an alert file that belongs in the
// kustomization resources list, otherwise null.
function maybeAlertFileName(path) {
  const dir = `${config.github.alertsDir}/`;
  if (!path.startsWith(dir)) return null;
  const rest = path.slice(dir.length);
  if (rest.includes('/')) return null; // not directly in the alerts dir
  if (rest === 'kustomization.yaml') return null;
  return rest;
}

/**
 * Delete a file from the GitOps repo. No-op if the file is already gone.
 */
export async function deleteFile(path, message) {
  if (!enabled) {
    console.warn(`[git] GITHUB_TOKEN not set — skipping delete of ${path}`);
    return;
  }

  const sha = await getFileSha(path);
  if (!sha) return; // already absent

  await octokit.repos.deleteFile({
    owner: config.github.owner,
    repo: config.github.repo,
    path,
    branch: config.github.branch,
    message,
    sha,
  });

  const fileName = maybeAlertFileName(path);
  if (fileName) {
    await syncKustomization(
      fileName,
      'remove',
      `chore(alerts): remove ${fileName} from kustomization`
    );
  }
}