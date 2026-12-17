const WEEK = 7 * 86400_000;
const CHUNK = 512 * 1024;
const headers = { "cache-control": "private, no-store", "content-type": "application/octet-stream" };

// The reserved SQLite Durable Object is never bound to an app. Split below SQLite's row limit.
export class Archive {
  private sql: SqlStorage;
  constructor(private storage: DurableObjectStorage) {
    this.sql = storage.sql;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS letters (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, received INTEGER, attempts INTEGER DEFAULT 0, next INTEGER
    )`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS delivery ON letters(next)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS expiry ON letters(received)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS parts (id TEXT, n INTEGER, bytes BLOB, PRIMARY KEY(id,n))");
  }

  save(received: number, bytes: ArrayBuffer) {
    const id = crypto.randomUUID().replaceAll("-", "");
    this.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO letters(id,received,next) VALUES(?,?,?)", id, received, received);
      for (let i = 0; i < bytes.byteLength; i += CHUNK)
        this.sql.exec("INSERT INTO parts VALUES(?,?,?)", id, i, bytes.slice(i, i + CHUNK));
    });
  }

  clean(now: number) {
    this.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM parts WHERE id IN (SELECT id FROM letters WHERE received<=?)", now - WEEK);
      this.sql.exec("DELETE FROM letters WHERE received<=?", now - WEEK);
    });
  }

  firstExpiry() {
    const first = this.sql.exec<{ t: number | null }>("SELECT min(received) AS t FROM letters").one().t;
    return first === null ? null : first + WEEK;
  }

  pending() {
    return this.sql.exec<{ id: string; received: number; next: number; attempts: number }>(
      "SELECT id,received,next,attempts FROM letters WHERE next IS NOT NULL ORDER BY next LIMIT 1"
    ).toArray().map(row => ({ ...row, done: false }))[0];
  }

  retry(id: string, next: number) {
    this.sql.exec("UPDATE letters SET attempts=attempts+1,next=? WHERE id=?", next, id);
  }

  ack(message: string) {
    const match = /^ack:(\d{13})\.([a-f0-9]{32})$/.exec(message);
    return !!match && this.sql.exec("UPDATE letters SET next=NULL WHERE received=? AND id=? AND attempts>0 AND next IS NOT NULL",
      Number(match[1]), match[2]).rowsWritten > 0;
  }

  read(command: string, now: number) {
    const [op, value] = command.split(":");
    if (op === "list") {
      const rows = this.sql.exec("SELECT seq,received,id FROM letters WHERE received>? AND seq<? ORDER BY seq DESC LIMIT 10",
        now - WEEK, Number(value) || Number.MAX_SAFE_INTEGER).toArray();
      return Response.json(rows, { headers: { "cache-control": "private, no-store" } });
    }
    const [time, id] = value.split(".");
    const received = Number(time);
    if (received <= now - WEEK || !this.sql.exec("SELECT 1 FROM letters WHERE received=? AND id=?", received, id).toArray().length)
      return new Response(null, { status: 404, headers });
    const chunks = this.sql.exec<{ bytes: ArrayBuffer }>("SELECT bytes FROM parts WHERE id=? ORDER BY n", id);
    return new Response(new Blob(chunks.toArray().map(row => row.bytes)), { headers });
  }
}
