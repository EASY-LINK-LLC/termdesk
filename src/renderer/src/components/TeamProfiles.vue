<script setup lang="ts">
import {ref} from 'vue'
import {ArrowRight,KeyRound,LogOut,Pencil,Plus,RotateCw,ShieldCheck,Trash2,UsersRound} from '@lucide/vue'
import type {TeamProfile} from '../../../shared/team'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import Dialog from './ui/Dialog.vue'
import {notify} from '../tips'
import {reportTeamError} from '../teamView'

const props=defineProps<{items:TeamProfile[];busy:boolean;hasSession:boolean}>()
const emit=defineEmits<{
  add:[];logout:[];refresh:[];change:[items:TeamProfile[]];enter:[profile:TeamProfile,manual:boolean]
}>()
const api=window.termdesk!.team!
const loginTime=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'})
const target=ref<TeamProfile>(),note=ref(''),remove=ref(false),saving=ref(false)
function edit(profile:TeamProfile,removing=false){
  target.value=profile
  note.value=profile.note
  remove.value=removing
}
async function save(){
  const item=target.value
  if(!item||saving.value||props.busy)return
  saving.value=true
  try{
    const items=remove.value?await api.removeProfile(item.id):await api.renameProfile(item.id,note.value)
    emit('change',items)
    target.value=undefined
    notify(remove.value?'已移除本机工作区':'备注已保存')
  }catch(error){reportTeamError(error)}
  finally{saving.value=false}
}
</script>

<template>
  <section class="profiles">
    <header class="library-toolbar library-actions">
      <Button aria-haspopup="dialog" :disabled="busy||hasSession" @click="emit('add')"><Plus aria-hidden="true"/>添加工作区</Button>
      <Button v-if="hasSession" :disabled="busy" variant="ghost" @click="emit('logout')"><LogOut aria-hidden="true"/>退出当前团队</Button>
    </header>
    <section class="saved-cards" aria-labelledby="team-profiles-title">
      <h1 id="team-profiles-title">已保存工作区（{{items.length}}）</h1>
      <ul v-if="items.length" class="saved-card-list">
        <li v-for="item in items" :key="item.id" class="saved-card">
          <div class="saved-card-head">
            <span class="saved-card-icon"><UsersRound aria-hidden="true"/></span>
            <div class="saved-card-tools">
              <Button size="sm" variant="ghost" :disabled="busy" @click="edit(item)"><Pencil aria-hidden="true"/>编辑备注</Button>
              <Button size="icon-sm" variant="ghost" aria-label="刷新工作区" title="刷新工作区列表" :disabled="busy" @click="emit('refresh')"><RotateCw/></Button>
            </div>
          </div>
          <h2 :title="item.note||item.site">{{item.note||item.site}}</h2>
          <code :title="item.note?item.site:item.user">{{item.note?item.site:item.user}}</code>
          <dl class="saved-card-info">
            <template v-if="item.note"><dt>登录账号</dt><dd>{{item.user}}</dd></template>
            <dt>上次登录</dt><dd>{{loginTime.format(new Date(item.lastLogin))}}</dd>
          </dl>
          <div class="saved-card-actions">
            <Button v-if="item.hasPassword" size="sm" variant="ghost" :disabled="busy||hasSession" @click="emit('enter',item,true)"><KeyRound aria-hidden="true"/>更新密码</Button>
            <Button size="sm" variant="ghost" class="saved-card-remove" :disabled="busy" @click="edit(item,true)"><Trash2 aria-hidden="true"/>移除工作区</Button>
          </div>
          <div class="saved-card-foot">
            <span><ShieldCheck aria-hidden="true"/>{{item.hasPassword?'账号密码':'需验证身份'}}</span>
            <button type="button" :disabled="busy" @click="emit('enter',item,false)">进入工作区<ArrowRight aria-hidden="true"/></button>
          </div>
        </li>
      </ul>
      <div v-else class="feature-empty">
        <div class="feature-icon"><UsersRound/></div>
        <h2>暂无已保存工作区</h2>
      </div>
    </section>
    <Dialog v-if="target" :open="true" :title="remove?'移除工作区':'编辑备注'" :busy="saving"
      :description="remove?'从本机移除 '+target.user+' 在 '+target.site+' 的工作区及已保存的登录信息？':target.user+' · '+target.site"
      @update:open="!$event && (target=undefined)">
      <form v-if="!remove" id="team-note" class="host-form" @submit.prevent="save">
        <label>工作区备注<Input v-model="note" label="工作区备注" placeholder="例如：生产环境" maxlength="80" :disabled="saving"/></label>
      </form>
      <template #footer>
        <Button :disabled="saving" @click="target=undefined">取消</Button>
        <Button v-if="remove" variant="destructive" :disabled="saving" @click="save">移除</Button>
        <Button v-else variant="primary" form="team-note" type="submit" :disabled="saving">保存</Button>
      </template>
    </Dialog>
  </section>
</template>

<style scoped src="./ui/savedCards.css"></style>
<style scoped>
.profiles{display:flex;flex-direction:column;min-height:0;flex:1;overflow:hidden}
.saved-card{display:flex;flex-direction:column}
.saved-card code{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.saved-card-info{margin-bottom:12px}
.saved-card-actions{margin-top:auto}
.saved-card-foot{flex-wrap:wrap}
</style>
