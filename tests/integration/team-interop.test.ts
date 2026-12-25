import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {it,expect} from 'vitest'
import {prepareSignature,type PlanResponse} from '../../src/main/team/operations'
import type {TeamIdentity} from '../../src/shared/team'

it.skipIf(!process.env.OPSDESK_TERM_PLAN)('checks the Server-generated plan and exact byte digest before any card access',()=>{
  const plan:PlanResponse=JSON.parse(readFileSync(process.env.OPSDESK_TERM_PLAN!,'utf8'))
  const actor={org_id:'lab',user_id:'deploy',role:'ops'} as TeamIdentity
  const {payload,digest}=prepareSignature(plan,actor,plan.plan_id)
  expect(payload===plan.payload).toBe(true)
  expect(digest===createHash('sha256').update(Buffer.from(plan.payload!,'base64')).digest('hex')).toBe(true)
  expect(()=>prepareSignature({...plan,reason:'unrelated task'},actor,plan.plan_id)).toThrow(/不一致/)
})
