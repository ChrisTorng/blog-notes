// Stage a code update with exactly the live metadata and bindings, then deploy
// only after verifying the uploaded version. The content-only endpoint cannot
// explicitly preserve per-entrypoint cache exports.
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
const [worker, main, ...modules] = process.argv.slice(2);
const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } = process.env;
if (!token || !account) throw Error('Configure CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID in Actions settings.');
if (worker !== 'blog-notes' || !main) throw Error('Invalid Worker or module');
const base = 'https://api.cloudflare.com/client/v4/accounts/' + encodeURIComponent(account) + '/workers/scripts/' + encodeURIComponent(worker);
const headers = { Authorization: 'Bearer ' + token };
async function api(path, options={}) {
  const response = await fetch(base + path, { ...options, headers: {...headers,...options.headers} });
  const result = await response.json();
  if (!response.ok || !result.success) {
    // No binding values, credentials, or raw service responses in logs.
    throw Error('Worker API ' + path.split('?')[0] + ' failed: HTTP ' + response.status + ' (' + (result.errors||[]).map(x=>x.code).join(',') + ')');
  }
  return result.result;
}
async function activeVersion() {
  const deployments = await api('/deployments');
  const versions = deployments.deployments?.[0]?.versions;
  if (versions?.length !== 1 || versions[0].percentage !== 100) throw Error('Expected one fully deployed production version');
  return versions[0].version_id;
}
const version = id => api('/versions/' + encodeURIComponent(id));
const ordered = rows => [...rows].sort((a,b)=>a.name.localeCompare(b.name));
function expectedExports(runtime) {
  const exports = runtime?.exports;
  return exports?.PublicCache?.type === 'worker' && exports.PublicCache.cache?.enabled === true &&
    exports?.default?.type==='worker' && exports.default.cache?.enabled === false;
}
const current = await activeVersion();
const before = await version(current);
const runtime = before.resources.script_runtime;
const bindings = before.resources.bindings;
if (!expectedExports(runtime)) throw Error('Live PublicCache export metadata missing; do not deploy');
if (bindings.find(x=>x.name==='NOTE_MAIL_ENABLED')?.text !== '0') throw Error('Immediate note mail must remain disabled');
const latest = (await api('/versions')).items?.[0]?.id;
if (!latest) throw Error('Cannot determine latest uploaded version');
if (latest !== current && !isDeepStrictEqual(ordered((await version(latest)).resources.bindings),ordered(bindings))) {
  throw Error('Latest upload bindings differ from deployed bindings; cannot safely inherit');
}
const metadata = {
  main_module: main,
  bindings: bindings.map(x=>({name:x.name,type:'inherit'})),
  exports: runtime.exports,
  cache_options: runtime.cache_options,
  compatibility_date: runtime.compatibility_date,
  compatibility_flags: runtime.compatibility_flags,
  usage_model: runtime.usage_model,
};
const form = new FormData();
form.append('metadata', new Blob([JSON.stringify(metadata)], {type:'application/json'}));
for (const path of [main, ...modules]) {
  form.append(path, new Blob([await readFile(path)], {type: path.endsWith('.wasm') ? 'application/wasm' : 'application/javascript+module'}), path);
}
const uploaded = await api('/versions?bindings_inherit=strict',{method:'POST',body:form});
if (!uploaded.id) throw Error('Worker version upload returned no version ID');
const staged = await version(uploaded.id);
if (!expectedExports(staged.resources.script_runtime) ||
    !isDeepStrictEqual(staged.resources.script_runtime,runtime) ||
    !isDeepStrictEqual(ordered(staged.resources.bindings),ordered(bindings))) {
  throw Error('Staged version metadata or binding changed; production deployment refused');
}
if (await activeVersion() !== current || (await api('/versions')).items?.[0]?.id !== uploaded.id) {
  throw Error('Concurrent deployment/upload detected; production deployment refused');
}
await api('/deployments',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
  strategy:'percentage',versions:[{version_id:uploaded.id,percentage:100}],
})});
if (await activeVersion() !== uploaded.id) throw Error('Production version was not confirmed');
console.log('Verified Worker version deployed: matching bindings, runtime metadata and PublicCache export.');
