import { setImmediate } from 'node:timers/promises'
import { reporterScore } from './split.js'

export const PLAN_CHUNK = 1000
const CORE_SIZE = 4

function scratch(schema) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
  // An empty filename opens a private, automatically removed SQLite file.
  // The B-trees spill to disk, with a small page cache per plan or input set.
  const db = new DatabaseSync('')
  try {
    db.exec('PRAGMA temp_store=FILE; PRAGMA cache_size=-1024; PRAGMA journal_mode=OFF;' + schema)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export class PoolPlanRows {
  constructor() {
    this.db = scratch(`CREATE TABLE ranked (
      rank INTEGER, depth REAL, pool TEXT, pinned INTEGER,
      PRIMARY KEY(rank,depth,pool)
    ) WITHOUT ROWID;`)
    this.insert = this.db.prepare('INSERT INTO ranked VALUES (?,?,?,?)')
    this.page = this.db.prepare(`SELECT * FROM ranked WHERE (rank,depth,pool)>(?,?,?)
      ORDER BY rank,depth,pool LIMIT ${PLAN_CHUNK}`)
  }

  add(rows, accepts) {
    this.db.exec('BEGIN')
    // Ascending keys give the same order as descending rank flag and liquidity.
    for (const row of rows) {
      if (row.id && accepts(row)) this.insert.run(-row.topRanked, -(row.liquidity ?? 0), row.pool, row.pinned)
    }
    this.db.exec('COMMIT')
  }

  close() {
    this.db.close()
  }
}

export class PagedPoolPlan {
  constructor(chain, roster) {
    this.prefix = 'dex:' + chain + ':'
    this.roster = roster
    this.core = []
    this.db = scratch(`
      CREATE TABLE tail (priority INTEGER, pool TEXT, PRIMARY KEY(priority,pool)) WITHOUT ROWID;
      CREATE TABLE rest (position INTEGER PRIMARY KEY, pool TEXT);
    `)
    this.firstTail = this.db.prepare('SELECT pool FROM tail ORDER BY priority,pool LIMIT ?')
    this.afterTail = this.db.prepare('SELECT pool FROM tail WHERE (priority,pool)>(?,?) ORDER BY priority,pool LIMIT ?')
    const restPage = this.db.prepare('SELECT pool FROM rest WHERE position>=? AND position<? ORDER BY position')
    this.tail = { length: 0 }
    this.rest = { length: 0, slice: (start, end) => restPage.all(start, end).map(({ pool }) => this.row(pool)) }
  }

  row(pool) {
    return { pool, id: this.prefix + pool }
  }

  id(row) {
    return row.id
  }

  async build(rows, pinLimit, focused, cancelled) {
    const addTail = this.db.prepare('INSERT INTO tail VALUES (?,?)')
    const addRest = this.db.prepare('INSERT INTO rest VALUES (?,?)')
    // The rank key is either -1 or 0.
    let pins = 0, visited = 0, rank = -2, depth = 0, pool = ''
    while (!cancelled()) {
      const page = rows.page.all(rank, depth, pool)
      this.db.exec('BEGIN')
      for (const { pool, pinned } of page) {
        const row = this.row(pool)
        const pin = pins < pinLimit && (pinned || focused(row.id))
        if (pin) pins++
        if (visited++ < CORE_SIZE || pin) this.core.push(row)
        else {
          const priority = this.roster.priority(row.id)
          if (priority === null) addRest.run(this.rest.length++, pool)
          else {
            addTail.run(-priority, pool)
            this.tail.length++
          }
        }
      }
      this.db.exec('COMMIT')
      if (page.length < PLAN_CHUNK) return
      ;({ rank, depth, pool } = page.at(-1))
      await setImmediate()
    }
  }

  takeTail(last, limit) {
    const count = Math.min(limit, this.tail.length)
    if (!count) return []
    if (!last) return this.firstTail.all(count).map(({ pool }) => this.row(pool))
    // Score the previous cursor even when its pool no longer belongs to the tail.
    const rows = this.afterTail.all(-reporterScore(last, this.roster.own), last.slice(this.prefix.length), count)
    if (rows.length < count) rows.push(...this.firstTail.all(count - rows.length))
    return rows.map(({ pool }) => this.row(pool))
  }

  close() {
    this.db.close()
  }
}
