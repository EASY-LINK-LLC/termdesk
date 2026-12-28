import { randomUUID } from 'node:crypto'
import type { BrowseRequest, ConnectionInput } from '../../shared/dataSources'
import type { DocumentStore } from '../workspaceDatabase'
import { SourceProfiles, type SavedSource } from './profiles'
import { createDriver, InputError, type Driver } from './drivers'

// Never relay driver messages: they can include SQL, connection strings or credentials.
function report(error: unknown, connecting: boolean) {
  if (error instanceof InputError) return error
  const { code, message } = error as {code?:string; message?:string} ?? {}
  if (code === 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED') return Error('远程 MySQL 首次认证需要安全连接，请启用 TLS')
  if (['ER_ACCESS_DENIED_ERROR','28P01','28000'].includes(code ?? '') || /^(WRONGPASS|NOAUTH)/.test(message ?? ''))
    return Error('认证失败，请检查用户名和密码')
  if (code === 'ER_BAD_DB_ERROR' || code === '3D000' || /DB index/.test(message ?? '')) return Error('数据库不存在或库编号无效')
  if (code === 'ECONNREFUSED' || code === 'ENOTFOUND') return Error('无法连接，请检查主机、端口及服务状态')
  if (/CERT|TLS|SSL/.test(code ?? '') || /SSL|certificate/i.test(message ?? '')) return Error('TLS 连接失败，请核对证书和服务配置')
  if (code === '57014' || code === 'ETIMEDOUT') return Error('数据库请求超时')
  if (connecting) return Error('连接失败，请检查地址、认证信息和 TLS 设置')
  const reason = code && /^[A-Z0-9_]{1,48}$/.test(code) ? '（'+code+'）' : ''
  return Error('查询失败，请检查语法、对象类型和访问权限'+reason)
}

interface Session {
  id: string
  profileId: string
  driver: Driver
  abort: AbortController
  busy: boolean
}
export class DataSources {
  readonly profiles: SourceProfiles
  private active?: Session
  private testing?: Session
  constructor(store: DocumentStore, private closed: (session: string)=>void) {
    this.profiles = new SourceProfiles(store)
  }
  private stop(session: Session) {
    if (session.abort.signal.aborted) return
    session.abort.abort()
    if (this.testing === session) this.testing = undefined
    if (this.active === session) {
      this.active = undefined
      this.closed(session.id)
    }
    session.driver.close()
  }
  disconnect(profileId?: string) {
    for (const session of [this.active,this.testing]) {
      if (session && (!profileId || session.profileId === profileId)) this.stop(session)
    }
  }
  private async task<T>(session: Session, run: ()=>Promise<T>, connecting=false) {
    if (session.busy) throw Error('已有数据库请求正在执行')
    session.busy = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let cancel: ()=>void
    const timeout = new Promise<never>((_,reject)=>{
      cancel = ()=>reject(new InputError('数据库连接已断开'))
      session.abort.signal.addEventListener('abort',cancel,{once:true})
      timer = setTimeout(()=>{
        reject(new InputError('数据库请求超时，连接已断开'))
        this.stop(session)
      }, connecting ? 10000 : 20000)
    })
    try {
      return await Promise.race([run(),timeout])
    } catch (error) { throw report(error,connecting) }
    finally {
      session.busy = false
      clearTimeout(timer)
      session.abort.signal.removeEventListener('abort',cancel!)
    }
  }
  private async open(profile: SavedSource, test: boolean) {
    if (test && this.testing) throw Error('正在测试连接')
    if (!test && this.active) this.stop(this.active)
    const id = randomUUID()
    let driver: Driver
    try {
      driver = createDriver(profile,()=>{
        const current = test ? this.testing : this.active
        if (current?.id === id) this.stop(current)
      })
    } catch (error) { throw report(error,true) }
    const session = {id,profileId:profile.id,driver,abort:new AbortController(),busy:false}
    if (test) this.testing = session
    else this.active = session
    try {
      await this.task(session,()=>driver.ready(),true)
      if (session.abort.signal.aborted) throw Error('连接已断开')
      return id
    } catch(error) {
      this.stop(session)
      throw error
    } finally { if(test) this.stop(session) }
  }
  async test(input: ConnectionInput) { await this.open(this.profiles.resolve(input),true) }
  connect(id: string,revision: string) { return this.open(this.profiles.get(id,revision),false) }
  private current(id: string) {
    if (!this.active || this.active.id !== id) throw Error('数据库连接已断开，请重新连接')
    return this.active
  }
  catalog(id: string,search: string,cursor: string) {
    const session = this.current(id)
    return this.task(session,()=>session.driver.catalog(search,cursor))
  }
  browse(id: string,request: BrowseRequest) {
    const session = this.current(id)
    return this.task(session,()=>session.driver.browse(request))
  }
}
