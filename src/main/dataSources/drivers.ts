import mysql from 'mysql2'
import pg from 'pg'
import Cursor from 'pg-cursor'
import { Redis } from 'ioredis'
import { pageSize, type BrowseRequest, type Catalog, type GridResult } from '../../shared/dataSources'
import type { SavedSource } from './profiles'

export interface Driver {
  ready(): Promise<unknown>
  catalog(search: string, cursor: string): Promise<Catalog>
  browse(request: BrowseRequest): Promise<GridResult>
  close(): void
}
export class InputError extends Error {}
const check = (value: unknown, max = 65536) => {
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) throw new InputError('查询内容无效或过长')
  return value
}
function offset(value: number) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 1e9) throw new InputError('分页位置无效')
  return value
}
export function readSQL(value: string) {
  const sql = check(value).trim().replace(/;$/, '').trim()
  // Also enforce read-only transactions and a single statement at the protocol level.
  if (!/^(select|with|show|describe|desc|explain)\b/i.test(sql) || /\/\*!|\binto\b|\bfor\s+update\b/i.test(sql))
    throw new InputError('仅支持单条只读查询，如 SELECT、SHOW 或 EXPLAIN')
  return sql
}

class Grid {
  private start = performance.now()
  private remaining = 2_000_000
  private result: GridResult = { columns: [], rows: [], duration: 0 }
  constructor(private limit: number) {}
  add(row: unknown[]) {
    if (this.result.rows.length >= this.limit) { this.result.more = true; return }
    const cells = row.slice(0, 256).map(value => {
      if (value === null) return null
      const text = Buffer.isBuffer(value) ? '0x' + value.subarray(0,8192).toString('hex') : String(value)
      const size = Math.min(this.remaining, 16384, text.length)
      this.remaining -= size
      if (size === text.length && !(Buffer.isBuffer(value) && value.length > 8192)) return text
      this.result.truncated = true
      return text.slice(0,size) + '…'
    })
    this.result.rows.push(cells)
  }
  finish(columns: string[]) {
    if (columns.length > 256) this.result.truncated = true
    this.result.columns = columns.slice(0,256).map(name => name.slice(0,512))
    this.result.duration = Math.round(performance.now() - this.start)
    return this.result
  }
}
type RunSQL = (sql: string, limit: number) => Promise<GridResult>
function sqlBrowser(postgres: boolean, run: RunSQL, list: (search: string, start: number) => Promise<string[][]>) {
  const quote = postgres ? '"' : '`'
  const identifier = (name: string) => quote + check(name,128).replaceAll(quote, quote + quote) + quote
  return {
    async catalog(search: string, cursor: string) {
      const start = offset(Number(cursor))
      const rows = await list(check(search,256),start)
      const items = rows.slice(0,pageSize).map(([schema,name]) => ({schema,name}))
      return { items, next: rows.length > pageSize ? String(start + pageSize) : undefined }
    },
    async browse(request: BrowseRequest) {
      if (request.kind === 'query') return run(readSQL(request.text), 200)
      if (request.kind !== 'table') throw new InputError('请选择数据表')
      const table = identifier(request.item.schema) + '.' + identifier(request.item.name)
      return run(`SELECT * FROM ${table} LIMIT ${pageSize+1} OFFSET ${offset(request.offset)}`, pageSize)
    }
  }
}

function mysqlDriver(config: SavedSource, lost: () => void): Driver {
  const {host,port,user,password,database,tls} = config
  const client = mysql.createConnection({
    host, port, user, password, database: database || undefined, connectTimeout: 8000,
    ssl: tls ? { rejectUnauthorized:true, verifyIdentity:true } : undefined,
    // Only local TCP sockets may request the initial MySQL 8 authentication key.
    allowPublicKeyRetrieval: !tls && (host === '127.0.0.1' || host === '::1'),
    multipleStatements:false, flags:['-LOCAL_FILES'], rowsAsArray:true, supportBigNumbers:true,
    bigNumberStrings:true, dateStrings:true, jsonStrings:true
  })
  client.on('error',lost).on('end',lost)
  const db = client.promise()
  async function run(sql: string, limit: number) {
    const grid = new Grid(limit)
    await db.query('START TRANSACTION READ ONLY')
    try {
      return await new Promise<GridResult>((resolve,reject) => {
        let columns: string[] = []
        client.query(sql)
          .on('fields', fields => { columns = Array.isArray(fields) ? fields.map(field => field.name) : [] })
          .on('result', row => { if (Array.isArray(row)) grid.add(row) })
          .on('error',reject)
          .on('end',()=>resolve(grid.finish(columns)))
      })
    } finally { await db.query('ROLLBACK') }
  }
  return {
    ready: async () => {
      await db.query('SET SESSION sql_select_limit = 201, max_execution_time = 15000')
      await db.query('SELECT 1')
    },
    close: () => client.destroy(),
    ...sqlBrowser(false,run,async (search,start) => {
      const [rows] = await db.execute(`SELECT table_schema, table_name FROM information_schema.tables
        WHERE ${database ? 'table_schema = DATABASE()' : "table_schema NOT IN ('information_schema','performance_schema','mysql','sys')"}
        AND LOCATE(LOWER(?),LOWER(CONCAT(table_schema,'.',table_name))) > 0
        ORDER BY table_schema, table_name LIMIT ${pageSize+1} OFFSET ${start}`, [search])
      return rows as unknown as string[][]
    })
  }
}

function postgresDriver(config: SavedSource, lost: () => void): Driver {
  const {host,port,user,password,database,tls} = config
  const client = new pg.Client({ host, port, user, password: async()=>password, database,
    ssl: tls ? { rejectUnauthorized:true } : false, connectionTimeoutMillis:8000, statement_timeout:15000,
    application_name:'TermDesk' })
  client.on('error',lost).on('end',lost)
  async function run(sql: string, limit: number) {
    const grid = new Grid(limit)
    await client.query('BEGIN READ ONLY')
    try {
      const cursor = client.query(new Cursor<string[]>(sql,[],{rowMode:'array',types:{getTypeParser:()=>(text:string)=>text}}))
      try {
        return await new Promise<GridResult>((resolve,reject) => {
          cursor.read(limit+1,(error,rows,result) => {
            if (error) return reject(error)
            for (const row of rows) grid.add(row)
            resolve(grid.finish(result.fields.map(field=>field.name)))
          })
        })
      } finally { await cursor.close() }
    } finally { await client.query('ROLLBACK') }
  }
  return {
    ready: async () => { await client.connect(); await client.query('SELECT 1') },
    close: () => { void client.end().catch(()=>{}) },
    ...sqlBrowser(true,run,async (search,start) => {
      const { rows } = await client.query<string[]>({ rowMode:'array', text:`SELECT table_schema, table_name
        FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog','information_schema')
        AND strpos(lower(table_schema || '.' || table_name),lower($1)) > 0
        ORDER BY table_schema, table_name LIMIT ${pageSize+1} OFFSET ${start}`, values:[search] })
      return rows
    })
  }
}

const readCommands = new Set(['GET','STRLEN','TYPE','TTL','PTTL','EXISTS','HGET','HLEN','HEXISTS','LLEN','LINDEX',
  'SCARD','SISMEMBER','ZCARD','ZSCORE','ZRANK','XLEN','DBSIZE','PING'])
export function redisArgs(text: string) {
  const input = check(text).trim()
  const parts = input.match(/"(?:[^"\\]|\\.)*"|[^\s"]+/g) ?? []
  if (parts.join(' ').replace(/\s+/g,' ') !== input.replace(/\s+/g,' ')) throw new InputError('请检查参数的双引号和空格')
  const command = parts.shift()?.toUpperCase() ?? ''
  if (!readCommands.has(command)) throw new InputError('请输入支持的只读命令，如 GET、HGET、TYPE、TTL 或 DBSIZE')
  try { return { command, args: parts.map(part=>part.startsWith('"') ? JSON.parse(part) as string : part) } }
  catch { throw new InputError('请检查参数的双引号和转义字符') }
}
function redisDriver(config: SavedSource, lost: () => void): Driver {
  const {host,port,user,password,database,tls} = config
  const client = new Redis({host, port, disableClientInfo:true,
    tls:tls ? {rejectUnauthorized:true} : undefined, lazyConnect:true, connectTimeout:8000,
    retryStrategy:()=>null,enableReadyCheck:false,enableOfflineQueue:false,maxRetriesPerRequest:0})
  client.on('error',()=>{}).on('end',lost)
  return {
    ready: async()=>{
      await client.connect()
      if (user) await client.auth(user,password)
      else if (password) await client.auth(password)
      if (database !== '0') await client.select(Number(database))
      await client.ping()
    },
    close: ()=>client.disconnect(),
    async catalog(search,cursor) {
      if (!/^\d{1,20}$/.test(cursor)) throw new InputError('游标无效')
      const match = '*' + check(search,256).replace(/[?*\[\]\\]/g,'\\$&') + '*'
      const items = []
      let next = cursor
      for (let i=0; i<10; i++) {
        const [position,keys] = await client.scan(next,'MATCH',match,'COUNT',100)
        for (const name of keys) items.push({schema:'',name})
        next = position
        if (next === '0' || items.length) break
      }
      return {items,next:next === '0' ? undefined : next}
    },
    async browse(request) {
      const grid = new Grid(pageSize)
      if (request.kind === 'query') {
        const {command,args} = redisArgs(request.text)
        const value = await client.call(command,...args)
        grid.add([value])
        return grid.finish([command])
      }
      if (request.kind !== 'key') throw new InputError('请选择键')
      const key = check(request.name)
      const type = await client.type(key)
      if (type === 'none') throw new InputError('键不存在或已过期，请刷新')
      const ttl = await client.ttl(key)
      const label = type + ' · ' + (ttl === -1 ? '永久' : 'TTL ' + ttl + ' 秒')
      if (type === 'string') {
        const value = await client.getrange(key,0,65535)
        grid.add([value])
        return grid.finish([label])
      }
      if (type === 'list') {
        const values = await client.lrange(key,0,pageSize)
        values.forEach((value,i)=>grid.add([i,value]))
        return grid.finish(['索引',label])
      }
      if (type === 'stream') {
        const entries = await client.xrange(key,'-','+','COUNT',pageSize+1)
        for (const [id,fields] of entries) grid.add([id,JSON.stringify(fields)])
        return grid.finish(['ID',label])
      }
      if (type === 'zset') {
        const values = await client.zrange(key,0,pageSize,'WITHSCORES')
        for(let i=0;i<values.length;i+=2) grid.add([values[i],values[i+1]])
        return grid.finish([label,'分数'])
      }
      if (type !== 'hash' && type !== 'set') return grid.finish([label])
      const [cursor,values] = type === 'hash' ? await client.hscan(key,'0','COUNT',pageSize) : await client.sscan(key,'0','COUNT',pageSize)
      if (type === 'hash') {
        for(let i=0;i<values.length;i+=2) grid.add([values[i],values[i+1]])
      } else values.forEach(value=>grid.add([value]))
      const result = grid.finish(type === 'hash' ? ['字段',label] : [label])
      if (cursor !== '0') result.more = true
      return result
    }
  }
}

export function createDriver(config: SavedSource,lost:()=>void) {
  switch(config.engine) {
    case 'mysql': return mysqlDriver(config,lost)
    case 'postgres': return postgresDriver(config,lost)
    case 'redis': return redisDriver(config,lost)
  }
}
