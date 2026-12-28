import { it, expect, describe } from 'vitest'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { DataSources } from '../src/main/dataSources'
import { redisArgs, readSQL } from '../src/main/dataSources/drivers'
import { engines, type ConnectionInput, type Engine } from '../src/shared/dataSources'

it('accepts read commands and rejects writes and local file output',()=>{
  expect(redisArgs('get "a b"')).toEqual({command:'GET',args:['a b']})
  for(const cmd of ['SET k v','DEL a','EVAL script','CONFIG SET a b']) expect(()=>redisArgs(cmd)).toThrow()
  expect(readSQL('SELECT 42;')).toBe('SELECT 42')
  for(const sql of ['DELETE FROM t','SELECT 1 INTO OUTFILE "/tmp/path"','SELECT 1 /*! INTO OUTFILE "x" */']) expect(()=>readSQL(sql)).toThrow()
})

// Opt-in only. All fixtures are disposable containers on random loopback ports.
describe.runIf(process.env.TERMDESK_DB_FIXTURES==='1')('database drivers',()=>{
  const docker = (...args:string[])=>execFileSync('docker',args,{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
  it.each(['mysql','postgres','redis'] as const)('connects, reads and disconnects %s',async(engine:Engine)=>{
    const password=randomUUID()
    const {user,port}=engines[engine]
    const args={
      mysql:['-e','MYSQL_ROOT_PASSWORD='+password,'-e','MYSQL_DATABASE=shop','mysql:8.4'],
      postgres:['-e','POSTGRES_PASSWORD='+password,'-e','POSTGRES_DB=shop','postgres:17-alpine'],
      redis:['redis:8','redis-server','--requirepass',password]
    }
    const container=docker('run','--rm','--pull=never','-d','-p','127.0.0.1::'+port,...args[engine])
    let stored:string|undefined
    const closed:string[]=[]
    const service=new DataSources({read:()=>stored,write:(_,text)=>{stored=text}},id=>closed.push(id))
    try {
      const hostPort=Number(docker('port',container,String(port)).split(':').at(-1))
      const input:ConnectionInput={engine,name:'test',host:'127.0.0.1',port:hostPort,user,password,database:engine==='redis'?'2':'shop',tls:false}
      const saved=service.profiles.save(input)
      for(let i=0;;i++){
        try{await service.test(input);break}catch(error){if(i>=60)throw error;await wait(500)}
      }
      await expect(service.test({...input,password:'wrong'})).rejects.toThrow()
      await expect(service.test({...input,tls:true})).rejects.toThrow()
      if(engine==='redis'){
        docker('exec',container,'redis-cli','-a',password,'-n','2','SET','sample key','hello')
        await expect(service.test({...input,database:'999'})).rejects.toThrow()
      }else{
        const sql="CREATE TABLE sample (id INT, label VARCHAR(32)); INSERT INTO sample VALUES (1,'hello'),(2,NULL);"
        if(engine==='mysql')docker('exec',container,'mysql','-uroot','-p'+password,'shop','-e',sql)
        else docker('exec',container,'psql','-U','postgres','-d','shop','-c',sql)
      }
      const id=await service.connect(saved.id,saved.revision)
      const {items}=await service.catalog(id,'sample','0')
      expect(items).toHaveLength(1)
      const query=(text:string)=>service.browse(id,{kind:'query',text})
      if(engine==='redis'){
        const result=await service.browse(id,{kind:'key',name:items[0].name})
        expect(result.rows).toEqual([['hello']])
        expect((await query('GET "sample key"')).rows).toEqual([['hello']])
        await expect(query('FLUSHDB')).rejects.toThrow()
        for (const [command,key,...values] of [
          ['HSET','h','field','hello'],['RPUSH','l','hello'],['SADD','s','hello'],
          ['ZADD','z','5','hello'],['XADD','x','*','field','hello']
        ]) {
          docker('exec',container,'redis-cli','-a',password,'-n','2',command,key,...values)
          const result=await service.browse(id,{kind:'key',name:key})
          expect(JSON.stringify(result.rows)).toContain('hello')
        }
      }else{
        const result=await service.browse(id,{kind:'table',item:items[0],offset:0})
        expect(result.columns).toEqual(['id','label'])
        expect(result.rows).toEqual([['1','hello'],['2',null]])
        await expect(query('DELETE FROM sample')).rejects.toThrow()
        await expect(query('SELECT 1; SELECT 2')).rejects.toThrow()
        await expect(query('SELECT * FROM missing_table')).rejects.toThrow()
        const large=await query('SELECT * FROM sample a CROSS JOIN sample b CROSS JOIN sample c CROSS JOIN sample d CROSS JOIN sample e CROSS JOIN sample f CROSS JOIN sample g CROSS JOIN sample h')
        expect(large.rows).toHaveLength(200)
        expect(large.more).toBe(true)
        expect((await query('SELECT COUNT(*) FROM sample')).rows).toEqual([['2']])
        const pending=query(engine==='mysql'?'SELECT SLEEP(2)':'SELECT pg_sleep(2)')
        await wait(60)
        await expect(query('SELECT 1')).rejects.toThrow('正在执行')
        service.disconnect()
        await expect(pending).rejects.toThrow('断开')
      }
      service.disconnect()
      expect(closed).toContain(id)
      expect(()=>service.catalog(id,'','0')).toThrow()
    }finally{
      service.disconnect()
      docker('stop','-t','1',container)
    }
  },75000)
})
