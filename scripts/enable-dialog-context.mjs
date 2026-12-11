#!/usr/bin/env node
// Apply the optional dictation chat-context bridge to an OpenClaw Gateway dist
// directory using Acorn AST structural matching (fail-closed on layout drift).
import { constants, copyFileSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const MARKER = 'doubao-dialog-context:v1';

function walk(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item.type === 'string') walk(item, visit);
      }
    } else if (value && typeof value.type === 'string') {
      walk(value, visit);
    }
  }
}

function stringValue(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0 && node.quasis.length === 1) {
    return node.quasis[0].value.cooked ?? node.quasis[0].value.raw;
  }
  return null;
}

function propKeyName(prop) {
  if (!prop || prop.type !== 'Property' || prop.computed) return null;
  if (prop.key.type === 'Identifier') return prop.key.name;
  return stringValue(prop.key);
}

function isIdent(node, name) {
  return node?.type === 'Identifier' && (!name || node.name === name);
}

function isAlreadyInstalled(source) {
  return (
    source.includes(MARKER) ||
    (source.includes('const dictationClientAuthority=') &&
      source.includes('dialogMessages = Array.isArray(messages) ? messages : messages?.materialize?.();'))
  );
}

async function loadAcornParse(dist) {
  const acornPath = resolve(dist, '../node_modules/acorn/dist/acorn.mjs');
  const mod = await import(pathToFileURL(acornPath).href);
  return mod.parse;
}

function findUniqueDispatcher(dist, parse) {
  const files = readdirSync(dist).filter(
    (name) => name.startsWith('server-in-process-dispatch-') && name.endsWith('.mjs')
  );
  const matches = [];
  for (const name of files) {
    const source = readFileSync(join(dist, name), 'utf8');
    if (!source.includes('dispatchGatewayRequestInProcess')) continue;
    const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
    let exportsNamed = false;
    for (const stmt of ast.body) {
      if (stmt.type === 'ExportNamedDeclaration') {
        if (stmt.declaration?.type === 'FunctionDeclaration' && stmt.declaration.id?.name === 'dispatchGatewayRequestInProcess') {
          exportsNamed = true;
        }
        for (const spec of stmt.specifiers || []) {
          if (spec.exported?.name === 'dispatchGatewayRequestInProcess') exportsNamed = true;
        }
      }
    }
    if (exportsNamed) matches.push(name);
  }
  if (matches.length !== 1) {
    throw new Error(`Unsupported layout: expected 1 in-process dispatcher module exporting dispatchGatewayRequestInProcess, found ${matches.length}`);
  }
  return matches[0];
}

function findUniqueHandler(dist) {
  const files = readdirSync(dist).filter(
    (name) => name.startsWith('handlers-') && name.endsWith('.mjs')
  );
  const matches = [];
  for (const name of files) {
    const file = join(dist, name);
    const source = readFileSync(file, 'utf8');
    if (
      source.includes('createTalkTranscriptionRelaySession(') &&
      source.includes('retainTalkClientRunAuthority(') &&
      source.includes('talk.session.create')
    ) {
      matches.push({ name, file, source });
    }
  }
  if (matches.length !== 1) {
    throw new Error(`Unsupported layout: expected 1 talk.session.create handler bundle, found ${matches.length}`);
  }
  return matches[0];
}

function analyzeTranscriptionBranch(ast) {
  let hasIncognitoHelper = false;
  walk(ast, (node) => {
    if (isIdent(node, 'isIncognitoSessionKey')) hasIncognitoHelper = true;
  });
  if (!hasIncognitoHelper) {
    throw new Error('Unsupported layout: isIncognitoSessionKey is not present in handler module');
  }

  const candidates = [];
  walk(ast, (node) => {
    if (node.type !== 'IfStatement') return;
    const test = node.test;
    if (test?.type !== 'BinaryExpression' || test.operator !== '===') return;
    if (stringValue(test.right) !== 'transcription' && stringValue(test.left) !== 'transcription') return;
    if (node.consequent?.type !== 'BlockStatement') return;

    const stmts = node.consequent.body;

    // 1. Locate retainTalkClientRunAuthority({ client, context, hasCurrentClientAuthority })
    const authCalls = [];
    walk(node.consequent, (inner) => {
      if (
        inner.type === 'CallExpression' &&
        isIdent(inner.callee, 'retainTalkClientRunAuthority') &&
        inner.arguments.length === 1 &&
        inner.arguments[0].type === 'ObjectExpression'
      ) {
        authCalls.push(inner.arguments[0]);
      }
    });
    if (authCalls.length !== 1) return;

    const authProps = new Map();
    for (const prop of authCalls[0].properties) {
      const k = propKeyName(prop);
      if (k && isIdent(prop.value)) authProps.set(k, prop.value.name);
    }
    const clientVar = authProps.get('client');
    const contextVar = authProps.get('context');
    const clientAuthVar = authProps.get('hasCurrentClientAuthority');
    if (!clientVar || !contextVar || !clientAuthVar) return;

    // 2. Locate try { <relay> = createTalkTranscriptionRelaySession({ ... }) }
    let relayTryIdx = -1;
    let relayObj = null;
    for (let idx = 0; idx < stmts.length; idx += 1) {
      if (stmts[idx].type !== 'TryStatement') continue;
      const calls = [];
      walk(stmts[idx].block, (inner) => {
        if (
          inner.type === 'CallExpression' &&
          isIdent(inner.callee, 'createTalkTranscriptionRelaySession') &&
          inner.arguments.length === 1 &&
          inner.arguments[0].type === 'ObjectExpression'
        ) {
          calls.push(inner.arguments[0]);
        }
      });
      if (calls.length === 1) {
        relayTryIdx = idx;
        relayObj = calls[0];
        break;
      }
    }
    if (relayTryIdx < 2 || !relayObj) return;

    // 3. Extract and cross-check properties from createTalkTranscriptionRelaySession({...})
    let relayContextVar = null;
    let hasAssertCurrent = false;
    let authorityVar = null;
    let targetVar = null;
    const plainSpreads = [];

    for (const prop of relayObj.properties) {
      if (prop.type === 'Property') {
        const k = propKeyName(prop);
        if (k === 'context' && isIdent(prop.value)) relayContextVar = prop.value.name;
        if (k === 'assertCurrent' && isIdent(prop.value, 'assertCurrent')) hasAssertCurrent = true;
        if (k === 'releaseAuthority' && isIdent(prop.value)) authorityVar = prop.value.name;
      } else if (prop.type === 'SpreadElement') {
        const arg = prop.argument;
        if (arg.type === 'Identifier') {
          plainSpreads.push(arg.name);
        } else if (
          arg.type === 'ConditionalExpression' &&
          isIdent(arg.test) &&
          arg.consequent.type === 'ObjectExpression' &&
          arg.consequent.properties.length === 1
        ) {
          const innerProp = arg.consequent.properties[0];
          if (
            propKeyName(innerProp) === 'sessionKey' &&
            innerProp.value.type === 'MemberExpression' &&
            !innerProp.value.computed &&
            isIdent(innerProp.value.object, arg.test.name) &&
            isIdent(innerProp.value.property, 'canonicalKey')
          ) {
            targetVar = arg.test.name;
          }
        }
      }
    }

    if (
      relayContextVar !== contextVar ||
      !hasAssertCurrent ||
      !authorityVar ||
      !targetVar ||
      plainSpreads.length !== 1
    ) {
      return;
    }
    const providerVar = plainSpreads[0];

    // 4. Verify preceding retain statement: const <authorityVar> = ...retain?.()
    let retainStmt = null;
    for (let idx = relayTryIdx - 1; idx >= Math.max(0, relayTryIdx - 3); idx -= 1) {
      const s = stmts[idx];
      if (
        s.type === 'VariableDeclaration' &&
        s.declarations.length === 1 &&
        isIdent(s.declarations[0].id, authorityVar)
      ) {
        let callsRetain = false;
        walk(s.declarations[0].init, (inner) => {
          if (
            inner.type === 'CallExpression' &&
            inner.callee?.type === 'MemberExpression' &&
            !inner.callee.computed &&
            isIdent(inner.callee.property, 'retain')
          ) {
            callsRetain = true;
          }
        });
        if (callsRetain) {
          retainStmt = s;
          break;
        }
      }
    }
    if (!retainStmt) return;

    candidates.push({
      ifStmt: node,
      retainStmt,
      relayObj,
      clientVar,
      contextVar,
      clientAuthVar,
      authorityVar,
      targetVar,
      providerVar,
    });
  });

  if (candidates.length !== 1) {
    throw new Error(
      `Unsupported layout: expected 1 transcription talk.session.create branch matching AST invariants, found ${candidates.length}`
    );
  }
  return candidates[0];
}

export async function planPatch(distDir) {
  const dist = resolve(distDir);
  const parse = await loadAcornParse(dist);
  const handler = findUniqueHandler(dist);
  const dispatcher = findUniqueDispatcher(dist, parse);

  if (isAlreadyInstalled(handler.source)) {
    return {
      dist,
      handler: handler.name,
      file: handler.file,
      dispatcher,
      current: true,
      source: handler.source,
      output: handler.source,
      bindings: null,
    };
  }

  const ast = parse(handler.source, { ecmaVersion: 'latest', sourceType: 'module' });
  const match = analyzeTranscriptionBranch(ast);
  const { ifStmt, retainStmt, relayObj, clientVar, contextVar, clientAuthVar, targetVar, providerVar } = match;

  const authCapture = `/* ${MARKER} */const dictationClientAuthority=${clientAuthVar};`;
  const bridge = `
let dialogMessages;
if (${targetVar} && !isIncognitoSessionKey(${targetVar}.canonicalKey) && ${providerVar}.provider?.id === "doubao-dictation" && ${providerVar}.providerConfig.useDialogContext) {
  try {
    const { dispatchGatewayRequestInProcess } = await import("./${dispatcher}");
    const history = await dispatchGatewayRequestInProcess("chat.history", {
      sessionKey: ${targetVar}.canonicalKey, limit: 4, maxBytes: 8192,
    }, {
      context: ${contextVar}, client: ${clientVar}, methodRegistry: ${contextVar}.getGatewayMethodRegistry?.(),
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
  const configSpread = `,...Array.isArray(dialogMessages)?{providerConfig:{...${providerVar}.providerConfig,dialogMessages}}:{}`;

  // Apply edits from end to start so earlier offsets remain exact.
  const edits = [
    { pos: relayObj.end - 1, text: configSpread },
    { pos: retainStmt.start, text: bridge },
    { pos: ifStmt.start, text: authCapture },
  ].sort((a, b) => b.pos - a.pos);

  let output = handler.source;
  for (const edit of edits) {
    output = output.slice(0, edit.pos) + edit.text + output.slice(edit.pos);
  }

  // Re-parse patched module with Acorn to guarantee valid JS syntax before writing.
  parse(output, { ecmaVersion: 'latest', sourceType: 'module' });

  return {
    dist,
    handler: handler.name,
    file: handler.file,
    dispatcher,
    current: false,
    source: handler.source,
    output,
    bindings: { clientVar, contextVar, clientAuthVar, targetVar, providerVar },
  };
}

export function applyPlan(plan, { check = false, dryRun = false } = {}) {
  if (plan.current) {
    console.log(`The dictation history bridge is already installed (${plan.handler}).`);
    return true;
  }
  if (check || dryRun) {
    console.log(
      `Needs patch: ${plan.handler} (dispatcher=${plan.dispatcher}, bindings=${JSON.stringify(plan.bindings)})`
    );
    return false;
  }
  if (readFileSync(plan.file, 'utf8') !== plan.source) {
    throw new Error('Installation changed during planning; no files written.');
  }
  const backup = plan.file + '.before-doubao-context';
  try {
    copyFileSync(plan.file, backup, constants.COPYFILE_EXCL);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  const temporary = plan.file + '.doubao-context-' + process.pid;
  try {
    writeFileSync(temporary, plan.output, { flag: 'wx', mode: statSync(plan.file).mode & 0o777 });
    renameSync(temporary, plan.file);
  } finally {
    rmSync(temporary, { force: true });
  }
  console.log(`The dictation history bridge is installed (${plan.handler}). Restart the Gateway to load it.`);
  return true;
}

function parseArgs(argv) {
  let check = false;
  let dryRun = false;
  let dist = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/enable-dialog-context.mjs [--check | --dry-run] [--dist PATH | /path/to/openclaw/dist]\n' +
          '--check exits 0 when current, 1 when patch is needed, 2 for unsupported layout.'
      );
      process.exit(0);
    } else if (arg === '--check') {
      check = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--dist') {
      if (!argv[i + 1]) throw new Error('--dist requires a directory path');
      dist = argv[++i];
    } else if (!arg.startsWith('-') && !dist) {
      dist = arg;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (!dist) {
    throw new Error('Usage: node scripts/enable-dialog-context.mjs [--check | --dry-run] /path/to/openclaw/dist');
  }
  return { check, dryRun, dist };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  try {
    const { check, dryRun, dist } = parseArgs(process.argv.slice(2));
    const plan = await planPatch(dist);
    const current = applyPlan(plan, { check, dryRun });
    if (check && !current) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
