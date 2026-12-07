import { it, expect, vi, afterEach } from 'vitest'
import { createResizeScheduler } from '../src/shared/resizeScheduler'
afterEach(()=>vi.useRealTimers())
it('coalesces a fullscreen resize burst and applies only the settled geometry',()=>{
 vi.useFakeTimers();const resize=vi.fn(),scheduler=createResizeScheduler(resize)
 for(let i=0;i<20;i++){scheduler.schedule();vi.advanceTimersByTime(16)}
 expect(resize).not.toHaveBeenCalled();vi.advanceTimersByTime(100);expect(resize).toHaveBeenCalledTimes(1)
 scheduler.schedule();vi.advanceTimersByTime(100);expect(resize).toHaveBeenCalledTimes(2)
})
it('cancels pending work when the terminal is disposed',()=>{
 vi.useFakeTimers();const resize=vi.fn(),scheduler=createResizeScheduler(resize)
 scheduler.schedule();scheduler.cancel();vi.runAllTimers();expect(resize).not.toHaveBeenCalled()
})
