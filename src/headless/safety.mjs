// Proteções contra ban, alinhadas aos Termos do PokeIdle:
// 1) intervalo mínimo entre comandos enviados ao jogo (não sobrecarregar o servidor);
// 2) checagem local de VPN/proxy: os Termos punem VPN, VPS e proxy para logar ou jogar.
// A checagem é só local (interfaces de rede e variáveis de proxy). Nada é enviado para fora.
import { networkInterfaces } from 'node:os';
import { execFileSync } from 'node:child_process';

export const MIN_FRAME_INTERVAL_MS = 150;
export const FRAME_BURST = 10;
export const MAX_QUEUED_FRAMES = 200;

/**
 * Envolve uma função de envio para limitar o ritmo de comandos ao jogo (balde de fichas):
 * permite rajadas curtas de até `burst` comandos, como um clique que manda várias ações, e depois
 * no máximo um comando a cada `minIntervalMs`. O excesso entra numa fila e sai na mesma ordem.
 * Devolve false quando a fila está cheia (o comando é descartado) ou quando o envio imediato falha.
 */
export function createFrameThrottle(sendNow, {
    minIntervalMs = MIN_FRAME_INTERVAL_MS,
    burst = FRAME_BURST,
    maxQueue = MAX_QUEUED_FRAMES,
    now = () => Date.now(),
    schedule = (fn, ms) => setTimeout(fn, ms),
    cancel = (t) => clearTimeout(t),
} = {}) {
    const queue = [];
    let tokens = burst;
    let refilledAt = now();
    let timer = null;

    const refill = () => {
        const t = now();
        const gained = (t - refilledAt) / minIntervalMs;
        if (gained > 0) {
            tokens = Math.min(burst, tokens + gained);
            refilledAt = t;
        }
    };

    const flush = () => {
        timer = null;
        refill();
        while (queue.length && tokens >= 1) {
            tokens -= 1;
            try { sendNow(queue.shift()); } catch { /* conexão caiu: o próximo comando tenta de novo */ }
        }
        if (queue.length) {
            timer = schedule(flush, Math.ceil((1 - tokens) * minIntervalMs));
            timer?.unref?.();
        }
    };

    const send = (frame) => {
        if (!frame) return false;
        if (!(minIntervalMs > 0)) return sendNow(frame) !== false;
        refill();
        if (!queue.length && tokens >= 1) {
            tokens -= 1;
            return sendNow(frame) !== false;
        }
        if (queue.length >= maxQueue) return false;
        queue.push(frame);
        if (!timer) flush();
        return true;
    };

    const clear = () => {
        queue.length = 0;
        if (timer) cancel(timer);
        timer = null;
    };

    return { send, clear, pending: () => queue.length };
}

// Tailscale e ZeroTier sao redes privadas entre os seus aparelhos (ex.: celular -> PC). Sem "exit node"
// o trafego do jogo continua saindo pela sua internet normal, com o seu IP de sempre, entao nao contam
// como VPN para os Termos. So bloqueamos quando o Tailscale esta mandando a internet por outro aparelho.
const MESH_IFACE = /^(tailscale|zt|zerotier)/i;
const VPN_IFACE = /^(tun|tap|wg|utun|ppp|ipsec|nordlynx|proton|mullvad)\d*/i;
const VPN_DESC = /(vpn|wireguard|openvpn|nordvpn|expressvpn|protonvpn|surfshark|mullvad|windscribe|cyberghost|hotspot shield)/i;
const PROXY_ENV = ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'https_proxy', 'http_proxy', 'all_proxy'];
const TAILNET_V4 = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./; // 100.64.0.0/10
const TAILNET_V6 = /^fd7a:115c:a1e0:/i;

export function isMeshInterface(name, addrs) {
    if (MESH_IFACE.test(String(name || ''))) return true;
    const ext = (Array.isArray(addrs) ? addrs : []).filter((a) => a && !a.internal);
    return ext.length > 0 && ext.every((a) => TAILNET_V4.test(String(a.address || '')) || TAILNET_V6.test(String(a.address || '')));
}

const TAILSCALE_BINS = process.platform === 'win32'
    ? ['tailscale', 'C:\\Program Files\\Tailscale\\tailscale.exe']
    : ['tailscale', '/usr/bin/tailscale', '/usr/local/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale'];
let exitNodeCache = { at: 0, value: false };

/** true quando o Tailscale esta usando um exit node (ai o IP do jogo muda). Sem CLI, assume que nao. */
export function tailscaleExitNodeActive({ run = execFileSync, now = Date.now() } = {}) {
    if (now - exitNodeCache.at < 60_000) return exitNodeCache.value;
    let value = false;
    for (const bin of TAILSCALE_BINS) {
        try {
            const out = run(bin, ['status', '--json'], { timeout: 2500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
            const json = JSON.parse(String(out || '{}'));
            value = Boolean(json?.ExitNodeStatus && (json.ExitNodeStatus.Online !== false));
            break;
        } catch { /* CLI ausente neste caminho: tenta o proximo */ }
    }
    exitNodeCache = { at: now, value };
    return value;
}

/**
 * Procura sinais locais de VPN ou proxy. Devolve a lista de motivos (vazia = nada encontrado).
 * É uma checagem de boa-fé: não pega tudo (ex.: VPN no roteador), mas evita o erro mais comum.
 * Tailscale/ZeroTier sem exit node nao contam (so ligam seus aparelhos, nao trocam o IP do jogo).
 */
export function detectVpnOrProxy({
    ifaces = networkInterfaces(),
    env = process.env,
    exitNode = tailscaleExitNodeActive,
} = {}) {
    const reasons = [];
    let meshUp = false;
    for (const [name, addrs] of Object.entries(ifaces || {})) {
        const up = Array.isArray(addrs) && addrs.some((a) => a && !a.internal);
        if (!up) continue;
        if (isMeshInterface(name, addrs)) { meshUp = true; continue; }
        if (VPN_IFACE.test(name) || VPN_DESC.test(name)) reasons.push(`interface de rede "${name}" parece VPN`);
    }
    if (meshUp) {
        let viaExit = false;
        try { viaExit = Boolean(exitNode()); } catch { viaExit = false; }
        if (viaExit) reasons.push('o Tailscale esta usando um exit node (a internet do jogo sai por outro aparelho); desligue o exit node, o acesso do celular continua funcionando');
    }
    for (const key of PROXY_ENV) {
        if (String(env?.[key] || '').trim()) {
            reasons.push(`variavel ${key} configura um proxy`);
            break;
        }
    }
    return reasons;
}
