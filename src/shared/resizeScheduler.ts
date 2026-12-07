/** Settle window geometry before reflowing terminal scrollback and resizing remote PTY. */
export function createResizeScheduler(resize:()=>void,delay=100){
 let timer:ReturnType<typeof setTimeout>|undefined
 return{
  schedule(){if(timer!==undefined)clearTimeout(timer);timer=setTimeout(()=>{timer=undefined;resize()},delay)},
  cancel(){if(timer!==undefined)clearTimeout(timer);timer=undefined}
 }
}
