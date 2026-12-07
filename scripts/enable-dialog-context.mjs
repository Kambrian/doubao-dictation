// Apply the optional history bridge to the supported OpenClaw Gateway build.
import { constants, copyFileSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [dist] = process.argv.slice(2);
if (!dist) throw new Error('Usage: node scripts/enable-dialog-context.mjs /path/to/openclaw/dist');

const build = JSON.parse(readFileSync(join(dist, 'build-info.json'), 'utf8'));
const supportedBuilds = {
  c690870c055d6fa0c7b421b5e95ed207b2f79704: ['handlers-0m6tcUqn.mjs', 'server-in-process-dispatch-B0a_ERMj.mjs', 's', 'p', 'm', 'h'],
  ba32dcf00fb71074f3e8bac94d14c1cb009430a0: ['handlers-M3tgXhcE.mjs', 'server-in-process-dispatch-CtmVo8L-.mjs', 'l', 'm', 'h', 'g'],
};
const files = Object.hasOwn(supportedBuilds, build.commit) && supportedBuilds[build.commit];
if (!files) throw new Error('Unsupported OpenClaw Gateway build: ' + build.commit);

const [handler, dispatcher, target, provider, authority, relay] = files;
const path = join(dist, handler);
const original = readFileSync(path, 'utf8');
const start = 'if(l===`transcription`){if(u!==`gateway-relay`||d!==`none`){';
const retain = `const ${authority}=a?.retain?.();let ${relay};try{${relay}=createTalkTranscriptionRelaySession(`;
const options = `context:r,connId:f,assertCurrent,releaseAuthority:${authority},...${target}?{sessionKey:${target}.canonicalKey}:{},...${provider}})`;
const bridge = `
let dialogMessages;
if (${target} && !isIncognitoSessionKey(${target}.canonicalKey) && ${provider}.provider?.id === "doubao-dictation" && ${provider}.providerConfig.useDialogContext) {
  try {
    const { dispatchGatewayRequestInProcess } = await import("./${dispatcher}");
    const history = await dispatchGatewayRequestInProcess("chat.history", {
      sessionKey: ${target}.canonicalKey, limit: 4, maxBytes: 8192,
    }, {
      context: r, client: i, methodRegistry: r.getGatewayMethodRegistry?.(),
      hasCurrentClientAuthority: dictationClientAuthority,
      assertPreparationCurrent: assertCurrent, signal: AbortSignal.timeout(1200), timeoutMs: 1200,
    });
    const messages = history?.messages;
    dialogMessages = Array.isArray(messages) ? messages : messages?.materialize?.();
  } catch {
    // History is optional. Never look up a different session or log its text.
  }
  assertCurrent();
}
`;

if (original.includes('const dictationClientAuthority=s;') &&
    original.includes('dialogMessages = Array.isArray(messages) ? messages : messages?.materialize?.();')) {
  console.log('The dictation history bridge is already installed.');
} else {
  function replaceOnce(source, before, after) {
    if (source.indexOf(before) < 0 || source.indexOf(before) !== source.lastIndexOf(before)) {
      throw new Error('The Gateway handler does not match the supported build.');
    }
    return source.replace(before, after);
  }

  let patched = replaceOnce(original, start, 'const dictationClientAuthority=s;' + start);
  patched = replaceOnce(patched, retain, bridge + retain);
  patched = replaceOnce(patched, options,
    options.slice(0, -2) + `,...Array.isArray(dialogMessages)?{providerConfig:{...${provider}.providerConfig,dialogMessages}}:{}})`);
  copyFileSync(path, path + '.before-doubao-context', constants.COPYFILE_EXCL);
  const temporary = path + '.doubao-context-' + process.pid;
  try {
    writeFileSync(temporary, patched, { flag: 'wx', mode: statSync(path).mode & 0o777 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  console.log('The dictation history bridge is installed. Restart the Gateway to load it.');
}
