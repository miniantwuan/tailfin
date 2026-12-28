// Fake GitHub REST API (v2022-11-28) for one repository, owner/app, private, default branch "main".
// Shapes follow docs.github.com/rest: issues and comments, repository, branches, git refs, and the
// contents API (GET a file as base64 with its blob sha; PUT to create or update, 409 when the sha is
// stale, 422 when an existing file's sha is missing). Files live per branch in memory.
//
// Every request is recorded in `calls` ({ method, url, auth, body }). Knobs for tests:
//   failNext        next n requests answer 500
//   conflictOnce    the next PUT to this path answers 409 after someone else changed the file
//   failPaths       paths (exact url) that answer 500 every time
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

const OWNER_REPO = 'owner/app';
const blobSha = (buf) => createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
const commitSha = () => createHash('sha1').update(String(Math.random())).digest('hex');
// GitHub wraps base64 content at 60 characters.
const wrap = (b64) => b64.replace(/(.{60})/g, '$1\n');

export async function startMockGithub({ files = {} } = {}) {
  const calls = [];
  const knobs = { failNext: 0, conflictOnce: null, failPaths: new Set() };
  let nextIssue = 1;
  const issues = [];
  // branch -> { head: sha, files: Map(path -> Buffer) }
  const branches = new Map([['main', { head: commitSha(), files: new Map(Object.entries(files).map(([p, t]) => [p, Buffer.from(t)])) }]]);

  const server = createServer((req, res) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => {
      const body = data ? JSON.parse(data) : undefined;
      calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      const send = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(obj));
      };
      const notFound = (message = 'Not Found') => send(404, { message, documentation_url: 'https://docs.github.com/rest', status: '404' });
      if (knobs.failNext > 0) {
        knobs.failNext--;
        return send(500, { message: 'boom' });
      }
      if (knobs.failPaths.has(req.url.split('?')[0])) return send(500, { message: 'boom' });

      const u = new URL(req.url, 'http://x');
      const prefix = `/repos/${OWNER_REPO}`;
      if (!u.pathname.startsWith(prefix)) return notFound();
      const p = u.pathname.slice(prefix.length);
      let m;

      // GET /repos/{owner}/{repo}
      if (req.method === 'GET' && p === '') return send(200, { id: 1, name: 'app', full_name: OWNER_REPO, private: true, default_branch: 'main' });

      // Issues and comments.
      if (req.method === 'POST' && p === '/issues') {
        const n = nextIssue++;
        const issue = {
          id: 1000 + n,
          number: n,
          title: body.title,
          body: body.body,
          labels: (body.labels ?? []).map((name) => ({ name })),
          state: 'open',
          url: `https://api.github.com/repos/${OWNER_REPO}/issues/${n}`,
          html_url: `https://github.com/${OWNER_REPO}/issues/${n}`,
        };
        issues.push(issue);
        return send(201, issue);
      }
      if (req.method === 'POST' && (m = p.match(/^\/issues\/(\d+)\/comments$/))) return send(201, { id: 1, body: body.body });

      // GET /repos/{owner}/{repo}/branches/{branch}
      if (req.method === 'GET' && (m = p.match(/^\/branches\/(.+)$/))) {
        const b = branches.get(decodeURIComponent(m[1]));
        return b ? send(200, { name: decodeURIComponent(m[1]), commit: { sha: b.head }, protected: false }) : notFound('Branch not found');
      }
      // GET /repos/{owner}/{repo}/git/ref/heads/{branch}
      if (req.method === 'GET' && (m = p.match(/^\/git\/ref\/heads\/(.+)$/))) {
        const name = decodeURIComponent(m[1]);
        const b = branches.get(name);
        return b ? send(200, { ref: `refs/heads/${name}`, node_id: 'x', object: { sha: b.head, type: 'commit' } }) : notFound();
      }
      // POST /repos/{owner}/{repo}/git/refs
      if (req.method === 'POST' && p === '/git/refs') {
        const name = body.ref?.replace(/^refs\/heads\//, '');
        if (!name || !body.sha) return send(422, { message: 'Invalid request.' });
        if (branches.has(name)) return send(422, { message: 'Reference already exists' });
        const from = [...branches.values()].find((b) => b.head === body.sha);
        if (!from) return send(422, { message: 'Object does not exist' });
        branches.set(name, { head: body.sha, files: new Map(from.files) });
        return send(201, { ref: body.ref, node_id: 'x', object: { sha: body.sha, type: 'commit' } });
      }

      // Contents.
      if ((m = p.match(/^\/contents\/(.+)$/))) {
        const path = m[1].split('/').map(decodeURIComponent).join('/');
        const branchName = (req.method === 'GET' ? u.searchParams.get('ref') : body?.branch) ?? 'main';
        const branch = branches.get(branchName);
        if (!branch) return notFound(`No commit found for the ref ${branchName}`);
        const meta = (buf) => ({
          type: 'file',
          name: path.split('/').at(-1),
          path,
          sha: blobSha(buf),
          size: buf.length,
          url: `https://api.github.com/repos/${OWNER_REPO}/contents/${path}?ref=${branchName}`,
          html_url: `https://github.com/${OWNER_REPO}/blob/${branchName}/${path}`,
          download_url: `https://raw.githubusercontent.com/${OWNER_REPO}/${branchName}/${path}?token=XYZ`,
        });
        if (req.method === 'GET') {
          const buf = branch.files.get(path);
          if (!buf) return notFound();
          return send(200, { ...meta(buf), encoding: 'base64', content: wrap(buf.toString('base64')) });
        }
        if (req.method === 'PUT') {
          if (typeof body?.message !== 'string' || typeof body?.content !== 'string') return send(422, { message: 'Invalid request.' });
          const existing = branch.files.get(path);
          if (knobs.conflictOnce === path && existing) {
            // Someone else edits the file first.
            knobs.conflictOnce = null;
            branch.files.set(path, Buffer.from(existing.toString('utf8').replace('## Roadmap Review', '## Roadmap Review\n- [ ] Added by someone else meanwhile')));
            return send(409, { message: `${path} does not match ${body.sha}`, documentation_url: 'https://docs.github.com/rest', status: '409' });
          }
          if (existing && !body.sha) return send(422, { message: `Invalid request.\n\n"sha" wasn't supplied.`, status: '422' });
          if (existing && body.sha !== blobSha(existing)) return send(409, { message: `${path} does not match ${body.sha}`, status: '409' });
          const buf = Buffer.from(body.content, 'base64');
          branch.files.set(path, buf);
          branch.head = commitSha();
          return send(existing ? 200 : 201, { content: meta(buf), commit: { sha: branch.head, message: body.message } });
        }
      }
      notFound();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    calls,
    knobs,
    issues,
    file: (path, branch = 'main') => branches.get(branch)?.files.get(path),
    hasBranch: (name) => branches.has(name),
    close: () => server.close(),
  };
}
