import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const Database = process.versions.bun
    ? require('bun:sqlite').Database
    : require('node:sqlite').DatabaseSync;

const defaultDbPath = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'database', 'lid.db');

class LidConverter {
    constructor(dbPath = defaultDbPath) {
        this.cache = new Map();
        this.cacheTTL = 60 * 60 * 1000;
        this.dbPath = dbPath;
        mkdirSync(dirname(dbPath), { recursive: true });
        this.db = new Database(dbPath);
        this.db.exec('PRAGMA journal_mode = DELETE; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
        this.db.exec('CREATE TABLE IF NOT EXISTS user_links (lid TEXT PRIMARY KEY, jid TEXT NOT NULL, updated_at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS idx_user_links_jid ON user_links (jid);');
        this.statements = {
            count: this.db.prepare('SELECT COUNT(*) AS count FROM user_links'),
            all: this.db.prepare('SELECT lid, jid FROM user_links'),
            byLid: this.db.prepare('SELECT jid FROM user_links WHERE lid = ?'),
            byJid: this.db.prepare('SELECT lid FROM user_links WHERE jid = ? LIMIT 1'),
            upsert: this.db.prepare('INSERT INTO user_links (lid, jid, updated_at) VALUES (?, ?, ?) ON CONFLICT(lid) DO UPDATE SET jid = excluded.jid, updated_at = excluded.updated_at'),
            insertIgnore: this.db.prepare('INSERT OR IGNORE INTO user_links (lid, jid, updated_at) VALUES (?, ?, ?)'),
            remove: this.db.prepare('DELETE FROM user_links WHERE lid = ?')
        };
        this.preloadCache();
    }

    _transaction(callback) {
        this.db.exec('BEGIN');
        try {
            callback();
            this.db.exec('COMMIT');
        } catch (err) {
            this.db.exec('ROLLBACK');
            throw err;
        }
    }

    _normalizeLid(lid) {
        if (!lid || typeof lid !== 'string') return null;
        const value = lid.trim();
        if (/^\d+$/.test(value)) return `${value}@lid`;
        return /^\d+@lid$/.test(value) ? value : null;
    }

    _normalizeJid(jid) {
        if (!jid || typeof jid !== 'string') return null;
        const value = jid.trim();
        if (/^\d+$/.test(value)) return `${value}@s.whatsapp.net`;
        return /^\d+@s\.whatsapp\.net$/.test(value) ? value : null;
    }

    _getCache(lid) {
        const cached = this.cache.get(lid);
        if (cached && Date.now() - cached.ts < this.cacheTTL) return cached.jid;
        if (cached) this.cache.delete(lid);
        return null;
    }

    _setCache(lid, jid) {
        this.cache.set(lid, { jid, ts: Date.now() });
    }

    async ensureLoaded() {
    }

    async saveLid(lid, jid) {
        try {
            const normalizedLid = this._normalizeLid(lid);
            const normalizedJid = this._normalizeJid(jid);
            if (!normalizedLid || !normalizedJid) return false;
            if (this._getCache(normalizedLid) === normalizedJid) return true;
            const existing = this.statements.byLid.get(normalizedLid);
            if (existing?.jid === normalizedJid) {
                this._setCache(normalizedLid, normalizedJid);
                return true;
            }
            this.statements.upsert.run(normalizedLid, normalizedJid, Date.now());
            this._setCache(normalizedLid, normalizedJid);
            return true;
        } catch (err) {
            console.error('saveLid error:', err.message);
            return false;
        }
    }

    async saveBatchLid(lidsArray) {
        try {
            if (!Array.isArray(lidsArray) || lidsArray.length === 0) return false;
            const items = [];
            for (const item of lidsArray) {
                const lid = this._normalizeLid(item?.lid);
                const jid = this._normalizeJid(item?.jid);
                if (lid && jid) items.push([lid, jid]);
            }
            if (items.length === 0) return false;
            const now = Date.now();
            this._transaction(() => {
                for (const [lid, jid] of items) this.statements.upsert.run(lid, jid, now);
            });
            for (const [lid, jid] of items) this._setCache(lid, jid);
            return true;
        } catch (err) {
            console.error('saveBatchLid error:', err.message);
            return false;
        }
    }

    preloadCache() {
        try {
            const rows = this.statements.all.all();
            const now = Date.now();
            this.cache.clear();
            for (const row of rows) this.cache.set(row.lid, { jid: row.jid, ts: now });
            console.log(`[LID] Cache loaded: ${rows.length} entries`);
            return rows.length;
        } catch (err) {
            console.error('preloadCache error:', err.message);
            return 0;
        }
    }

    async deleteLid(lid) {
        try {
            const normalizedLid = this._normalizeLid(lid);
            if (!normalizedLid) return false;
            this.statements.remove.run(normalizedLid);
            this.cache.delete(normalizedLid);
            return true;
        } catch (err) {
            console.error('deleteLid error:', err.message);
            return false;
        }
    }

    async saveIfNew(lid, jid) {
        try {
            const normalizedLid = this._normalizeLid(lid);
            const normalizedJid = this._normalizeJid(jid);
            if (!normalizedLid || !normalizedJid) return false;
            if (this._getCache(normalizedLid)) return false;
            const result = this.statements.insertIgnore.run(normalizedLid, normalizedJid, Date.now());
            const existing = this.statements.byLid.get(normalizedLid);
            if (existing?.jid) this._setCache(normalizedLid, existing.jid);
            return result.changes > 0;
        } catch (err) {
            console.error('saveIfNew error:', err.message);
            return false;
        }
    }

    async lidToJid(lid) {
        if (!lid || typeof lid !== 'string') return lid;
        if (lid.endsWith('@s.whatsapp.net') || lid.endsWith('@g.us')) return lid;
        const normalizedLid = this._normalizeLid(lid);
        if (!normalizedLid) return lid;
        const cached = this._getCache(normalizedLid);
        if (cached) return cached;
        try {
            const row = this.statements.byLid.get(normalizedLid);
            if (row?.jid) {
                this._setCache(normalizedLid, row.jid);
                return row.jid;
            }
            const fallback = global.db?.userLinks?.[normalizedLid]?.jid || global.db?.userLinks?.[normalizedLid.replace('@lid', '')]?.jid;
            if (fallback) {
                const normalizedJid = this._normalizeJid(fallback);
                if (normalizedJid) {
                    await this.saveLid(normalizedLid, normalizedJid);
                    return normalizedJid;
                }
            }
            return lid;
        } catch (err) {
            console.error('lidToJid error:', err.message);
            return lid;
        }
    }

    async jidToLid(jid) {
        if (!jid || typeof jid !== 'string') return jid;
        if (jid.endsWith('@lid')) return jid;
        const normalizedJid = this._normalizeJid(jid);
        if (!normalizedJid) return jid;
        try {
            const row = this.statements.byJid.get(normalizedJid);
            if (row?.lid) {
                this._setCache(row.lid, normalizedJid);
                return row.lid;
            }
            return jid;
        } catch (err) {
            console.error('jidToLid error:', err.message);
            return jid;
        }
    }

    async getPushName(lid) {
        const normalizedLid = this._normalizeLid(lid);
        if (!normalizedLid) return null;
        return global.db?.userLinks?.[normalizedLid]?.pushName || global.db?.userLinks?.[normalizedLid.replace('@lid', '')]?.pushName || null;
    }

    async hasLid(lid) {
        const normalizedLid = this._normalizeLid(lid);
        if (!normalizedLid) return false;
        if (this._getCache(normalizedLid)) return true;
        try {
            const row = this.statements.byLid.get(normalizedLid);
            if (row?.jid) this._setCache(normalizedLid, row.jid);
            return Boolean(row);
        } catch (err) {
            console.error('hasLid error:', err.message);
            return false;
        }
    }

    async batchToJid(ids) {
        if (!Array.isArray(ids)) return [];
        return Promise.all(ids.map((id) => this.lidToJid(id)));
    }

    async batchToLid(ids) {
        if (!Array.isArray(ids)) return [];
        return Promise.all(ids.map((id) => this.jidToLid(id)));
    }

    async refresh() {
        this.preloadCache();
    }

    clearCache() {
        this.cache.clear();
    }

    close() {
        this.db.close();
    }
}

const lidConverter = new LidConverter();

export { LidConverter, lidConverter };
export default lidConverter;
