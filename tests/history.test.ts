import { it, expect } from 'vitest'
import type { SFTPWrapper } from 'ssh2'
import { parseHistory, readHistory } from '../src/main/history'
it('parses Bash timestamps and Zsh extended history, newest first and bounded',()=>{
 expect(parseHistory('#1700000000\npwd\n: 1700000001:0;ls -la\npwd\n')).toEqual(['pwd','ls -la'])
 expect(parseHistory('partial command\ncomplete\n',true)).toEqual(['complete'])
 expect(parseHistory('bad\u0000command\n'+'x'.repeat(8193))).toEqual([])
 expect(parseHistory(Array.from({length:400},(_,i)=>'echo '+i).join('\n'))).toHaveLength(300)
})
it('reads only fixed history files, tail bounds reads, closes handles and skips symlinks',async()=>{
 const content=Buffer.from('x'.repeat(300000)+'\nlast command\n'),paths:string[]=[],reads:number[]=[];let closed=0
 const attrs=(mode:number,size=content.length)=>({size,isFile:()=>mode===0o100600,isSymbolicLink:()=>mode===0o120777})
 const s={realpath:(_p:string,done:Function)=>done(null,'/home/test'),lstat:(p:string,done:Function)=>{paths.push(p);done(null,attrs(p.endsWith('zsh_history')?0o120777:0o100600))},open:(_p:string,_f:string,done:Function)=>done(null,Buffer.from('handle')),fstat:(_h:Buffer,done:Function)=>done(null,attrs(0o100600)),read:(_h:Buffer,b:Buffer,offset:number,length:number,start:number,done:Function)=>{reads.push(length);const count=content.copy(b,offset,start,start+length);done(null,count)},close:(_h:Buffer,done:Function)=>{closed++;done()}} as unknown as SFTPWrapper
 expect(await readHistory(s)).toEqual(['last command']);expect(paths).toEqual(['/home/test/.bash_history','/home/test/.zsh_history']);expect(reads.reduce((a,b)=>a+b,0)).toBeLessThanOrEqual(256*1024);expect(closed).toBe(1)
})
it('returns empty for absent histories and does not expose server errors',async()=>{
 const s={realpath:(_p:string,done:Function)=>done(null,'/home/test'),lstat:(_p:string,done:Function)=>done({code:2})} as unknown as SFTPWrapper
 expect(await readHistory(s)).toEqual([])
 s.lstat=((_p:string,done:Function)=>done({code:3,message:'private server detail'})) as typeof s.lstat
 await expect(readHistory(s)).rejects.toThrow('无法读取命令历史，请检查权限')
})
