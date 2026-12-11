// Envio enxuto dos snapshots para a tela do Hub.
// A cada 1,25 s a tela pede o snapshot das 4 contas, e a maior parte dele (guia de jogo, Treinador de XP,
// lives, configuração) é idêntica ao do tique anterior. A tela diz o que já tem (`have`, por conta e por
// bloco, com o hash que recebeu); o que não mudou volta como `{ __same: 1 }` e a tela reaproveita o bloco
// que já guarda. Sem estado no processo principal: janela recarregada ou outra janela manda `have` vazio e
// recebe tudo.

// Blocos menores que isto vão sempre inteiros: não compensa nem calcular o hash.
export const MIN_DELTA_BLOCK_BYTES = 1024;
// Peso aproximado do marcador `{"__same":1}` mais a chave que o carrega.
const STUB_BYTES = 12;

/** Hash curto (FNV-1a 32 bits) do texto do bloco, com o tamanho junto para afastar colisão. */
export function hashText(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
        h ^= text.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return `${(h >>> 0).toString(36)}.${text.length.toString(36)}`;
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Monta o que vai pelo IPC: cada bloco grande que a tela já tem (mesmo hash) vira `{ __same: 1 }`.
 * `gameIntel` é partido em sub-blocos porque é lá que mora a maior parte do peso estático.
 * Cada conta devolve `__h` com o hash de todos os blocos grandes, para a tela pedir de novo na rodada seguinte.
 * Não altera os snapshots recebidos (eles são compartilhados com os alertas e a bandeja).
 * @param {Record<string, object>} snapshots Snapshots por conta.
 * @param {Record<string, Record<string, string>>} [have] Hashes que a tela já tem, por conta e por bloco.
 * @returns {{ payload: Record<string, object>, fullBytes: number, shippedBytes: number }}
 */
export function shipSnapshots(snapshots, have = {}) {
    const payload = {};
    let fullBytes = 0;
    let shippedBytes = 0;
    for (const [acc, snap] of Object.entries(snapshots || {})) {
        if (!isPlainObject(snap)) {
            payload[acc] = snap;
            continue;
        }
        const known = isPlainObject(have?.[acc]) ? have[acc] : {};
        const hashes = {};
        const ship = (path, value) => {
            const text = JSON.stringify(value);
            if (text === undefined) return value;
            const bytes = text.length + path.length + 4;
            fullBytes += bytes;
            if (text.length < MIN_DELTA_BLOCK_BYTES) {
                shippedBytes += bytes;
                return value;
            }
            const hash = hashText(text);
            hashes[path] = hash;
            if (known[path] === hash) {
                shippedBytes += STUB_BYTES + path.length;
                return { __same: 1 };
            }
            shippedBytes += bytes;
            return value;
        };
        const out = {};
        for (const [key, value] of Object.entries(snap)) {
            if (key === 'gameIntel' && isPlainObject(value)) {
                const sub = {};
                for (const [subKey, subValue] of Object.entries(value)) sub[subKey] = ship(`gameIntel.${subKey}`, subValue);
                out.gameIntel = sub;
            } else {
                out[key] = ship(key, value);
            }
        }
        out.__h = hashes;
        payload[acc] = out;
    }
    return { payload, fullBytes, shippedBytes };
}
