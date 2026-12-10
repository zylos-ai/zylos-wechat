import { constants } from 'node:fs';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, sep } from 'node:path';
import { MAX_UPLOAD_SIZE } from './media-upload.js';

const STAGED_ROOT = '/zylos/data/.c4-outbound';
const STAGED_PATH = /^\/zylos\/data\/\.c4-outbound\/[0-9a-f]{32}\/[^/]+$/;
const SENSITIVE_SEGMENT = /^(?:\.env|(?:\.ssh|\.gnupg|\.aws|\.config|\.git)$)/i;
const SENSITIVE_NAME = /^(?:id_rsa|id_ed25519|id_ecdsa|credentials|config\.json$)|\.(?:pem|key|p12|pfx)$/i;

export function parseDeliveryPacket(raw) {
  const packet = JSON.parse(raw);
  const id = packet?.c4_id;
  const validId = typeof id === 'string'
    ? /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n
    : Number.isSafeInteger(id) && id > 0;
  const hasAttachments = packet != null && Object.hasOwn(packet, 'attachments');
  if (packet?.version !== 1 || packet.channel !== 'wechat' || !validId
      || Object.keys(packet).length !== (hasAttachments ? 7 : 6)
      || typeof packet.endpoint_id !== 'string' || !packet.endpoint_id
      || (packet.session_group !== null && typeof packet.session_group !== 'string')
      || typeof packet.content !== 'string') {
    throw new Error('Invalid WeChat delivery packet');
  }

  if (!hasAttachments) return { ...packet, attachments: [] };
  const { attachments } = packet;
  if (!Array.isArray(attachments) || attachments.length < 1 || attachments.length > 10
      || packet.content.trimStart().startsWith('[MEDIA:')) {
    throw new Error('Invalid WeChat attachment packet');
  }
  for (const item of attachments) {
    if (!item || !['image', 'file'].includes(item.kind)
        || typeof item.path !== 'string' || !isAbsolute(item.path) || /[\0\r\n]/.test(item.path)
        || typeof item.name !== 'string' || !item.name || item.name === '.' || item.name === '..'
        || /[/\0\r\n]/.test(item.name) || Object.keys(item).length !== 3) {
      throw new Error('Invalid WeChat attachment descriptor');
    }
  }
  return packet;
}

async function allowedRoots() {
  const configuredRoot = process.env.ZYLOS_DIR || join(homedir(), 'zylos');
  const root = await realpath(configuredRoot).catch(() => configuredRoot);
  const workspace = join(root, 'workspace');
  const components = join(root, 'components');
  const entries = await readdir(components, { withFileTypes: true }).catch(() => []);
  const mediaDirs = entries.filter(entry => entry.isDirectory())
    .map(entry => join(components, entry.name, 'media'));
  const mediaRoots = await Promise.all(mediaDirs.map(async dir => {
    const canonical = await realpath(dir).catch(() => null);
    return canonical === dir ? canonical : null;
  }));
  const temporaryRoot = await realpath('/tmp').catch(() => null);
  const workspaceRoot = await realpath(workspace).catch(() => null);
  return [temporaryRoot, workspaceRoot, ...mediaRoots].filter(Boolean);
}

async function openAttachment({ path, name }, roots) {
  const canonical = await realpath(path);
  if (canonical !== path || !roots.some(root => path.startsWith(root + sep))
      || path.split(sep).some(segment => SENSITIVE_SEGMENT.test(segment))
      || SENSITIVE_SEGMENT.test(name) || SENSITIVE_NAME.test(name) || SENSITIVE_NAME.test(basename(path))) {
    throw new Error('source is outside the allowed attachment locations');
  }

  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.nlink !== 1 || opened.size > MAX_UPLOAD_SIZE) {
      throw new Error('source must be a regular, single-link file of at most 100 MB');
    }
    if (process.platform === 'linux') {
      if (await realpath(`/proc/self/fd/${handle.fd}`) !== canonical) {
        throw new Error('source changed while it was opened');
      }
    } else {
      const current = await stat(path);
      if (await realpath(path) !== canonical || current.dev !== opened.dev || current.ino !== opened.ino) {
        throw new Error('source changed while it was opened');
      }
    }
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

export async function openAttachments(attachments) {
  const sandboxed = process.env.ZYLOS_DATA_DIR === '/zylos/data';
  const roots = sandboxed ? [STAGED_ROOT] : await allowedRoots();
  const opened = [];
  try {
    for (const attachment of attachments) {
      if (sandboxed && (!STAGED_PATH.test(attachment.path) || basename(attachment.path) !== attachment.name)) {
        throw new Error('invalid staged attachment path');
      }
      opened.push(await openAttachment(attachment, roots));
    }
    return opened;
  } catch (error) {
    await Promise.allSettled(opened.map(handle => handle.close()));
    throw new Error(`Attachment ${opened.length + 1} of ${attachments.length} refused (${error.code || error.message}). No messages sent.`);
  }
}
