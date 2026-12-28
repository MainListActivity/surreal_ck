<script lang="ts">
  import { tick } from 'svelte';
  import { MessageCircleMore, Video, Users, FolderClosed, Settings, Plus, Search, Pin, BellOff, ChevronDown, ChevronRight, ArrowLeft, Ellipsis, Megaphone, X, Smile, AtSign, Image, Paperclip, ArrowUpRight, Send, Download, ThumbsUp, FileText, Check, Phone, Mic, MicOff, VideoOff, PhoneOff, Maximize2, Minimize2 } from '@lucide/svelte';
  import { people, jobs, images, exampleChats, chat, type Chat, type Attachment, type Message } from './data';
  import Cat from './Cat.svelte';
  const tabs = [['消息', MessageCircleMore],['会议',Video],['通讯录',Users],['文件',FolderClosed]] as const;
  const chats = $state(exampleChats());
  let current = $state(chats[0]);
  let page = $state('消息'), filter = $state('全部'), query = $state(''), term = $state('');
  let dialog = $state(''), panel = $state(''), menu = $state(''), mobileChat = $state(false);
  let expanded = $state(false), enterSend = $state(true), compact = $state(false);
  let drafts = $state<Record<string,string>>({}), attachments = $state<Record<string, Attachment | undefined>>({});
  let editor = $state<HTMLTextAreaElement>();
  let history = $state<HTMLDivElement>();
  let picker = $state<HTMLInputElement>();
  let search = $state<HTMLInputElement>();
  let selected = $state<Attachment>(), person = $state(3), mic = $state(false), camera = $state(false);
  let meeting = $state(''), meetingId = $state(''), answer = $state('');
  let unread = $derived(chats.reduce((n,c)=>n+c.unread,0));
  let visible = $derived(chats.filter(c => (filter==='全部'|| (filter==='未读' ? c.unread : c.id.startsWith('group'))) && (c.name.includes(query.trim()) || c.messages.some(m=>m.text.includes(query.trim())))).sort((a,b)=>Number(b.pin)-Number(a.pin)));
  let files = $derived(chats.flatMap(c=>c.messages.flatMap(m=>m.file ? [{file:m.file, from:c.name}] : [])));
  let pending = $derived(attachments[current.id]);
  function close(){ dialog=''; menu=''; term=''; answer=''; }
  function navigate(name:string){ page=name; mobileChat=false; panel=''; query=''; filter='全部'; close(); }
  async function openChat(c:Chat){
    close(); page='消息'; mobileChat=true; panel=''; current=c; c.unread=0;
    await tick(); if (history) history.scrollTop = history.scrollHeight;
  }
  function direct(id:number){
    let c=chats.find(c=>c.id===`person${id}`);
    if(!c){ chats.unshift(chat(id,'','')); c=chats[0]; }
    query=''; filter='全部'; void openChat(c);
  }
  function profile(id:number){ person=id; dialog='成员资料'; menu=''; }
  function showFile(file:Attachment){ selected=file; dialog='文件预览'; }
  function previewMeeting(title:string, video=false){ meeting=title; mic=false; camera=video; dialog='会前检查'; menu=''; }
  function switchPanel(name:string){ term=''; panel=panel===name?'':name; menu=''; }
  function pop(name:string){ menu=menu===name?'':name; }
  async function send(){
    const text=drafts[current.id]?.trim() || '';
    if(!text && !pending) return;
    current.messages.push({by:3,text,file:pending,time:new Date().toTimeString().slice(0,5)});
    drafts[current.id]=''; delete attachments[current.id]; expanded=false; menu='';
    const i=chats.indexOf(current); if(i>0) chats.unshift(...chats.splice(i,1));
    await tick(); if (history) history.scrollTop=history.scrollHeight; editor?.focus();
  }
  function insert(text:string){ drafts[current.id]=(drafts[current.id]||'')+text; menu=''; editor?.focus(); }
  function attach(){
    if (!picker) return;
    const file=picker.files?.[0]; if(!file)return;
    attachments[current.id]={name:file.name,size:`${Math.ceil(file.size/1024)} KB`,image:file.type.startsWith('image/'),url:URL.createObjectURL(file)}; picker.value='';
  }
  function react(m:Message){m.likes=(m.likes||0)+(m.liked?-1:1);m.liked=!m.liked;}
  function ask(q:string){
    if(!q.trim())return;
    const last=current.messages.filter(m=>m.by!==3).at(-1);
    if(q.includes('待办')||q.includes('评审')) answer=current.notice||'当前会话没有标记待办。';
    else if(q.includes('回复')) answer=last?.file?'收到，我先看看文件，稍后把反馈整理给你。':'好的，收到，谢谢！';
    else answer=current.messages.slice(-4).map(m=>`${people[m.by]}：${m.text || m.file?.name}`).join('\n')||'还没有可整理的消息。';
  }
  async function key(e:KeyboardEvent){
    if(e.key==='Escape'){ if(menu)menu='';else if(dialog)close();else if(expanded)expanded=false;else panel=''; }
    if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k'){e.preventDefault(); navigate('消息'); await tick();search?.focus();}
  }
</script>
<svelte:window onkeydown={key}/>
{#snippet avatar(id:string,size=44)}
  <img class="avatar" style:width="{size}px" src={images[`./assets/${id}.webp`]} alt="" />
{/snippet}
{#snippet fileCard(f:Attachment)}
  <div class="filecard">
    <button onclick={()=>showFile(f)} class="filemain"><span class="fileicon" class:picture={f.image}>{#if f.image}<Image/>{:else}<FileText/>{/if}</span><span><strong>{f.name}</strong><small>{f.size}</small></span></button>
    <a href={f.url} download={f.name} class="icon" title="下载文件"><Download size={18}/></a>
  </div>
{/snippet}
{#snippet contacts(ids:number[])}
  {#each ids.filter(i=>people[i].includes(term)) as i}
    <button class="entry" onclick={()=>profile(i)}>{@render avatar(`person${i}`,42)}<span>{people[i]}<small>{jobs[i]}</small></span><ChevronRight size={17}/></button>
  {:else}<p class="empty">没有匹配的成员</p>{/each}
{/snippet}
<div class="client" class:inChat={mobileChat} class:compact>
  <nav>
    <button class="brand" title="吉吉协作" onclick={()=>navigate('消息')}><Cat size={46}/></button>
    {#each tabs as [name,Icon]}
      <button class="navitem" class:active={name===page} onclick={()=>navigate(name)}><Icon size={24} strokeWidth={1.9}/>{name}
        {#if name==='消息' && unread}<b class="badge">{unread}</b>{/if}
      </button>
    {/each}
    <div class="spacer"></div>
    <button class="navitem settings" title="设置" onclick={()=>dialog='设置'}><Settings size={24}/></button>
    <button class="account" title="陆远 · 个人资料" onclick={()=>profile(3)}>{@render avatar('person3',42)}<i></i></button>
  </nav>
  {#if page==='消息'}
    <aside class="sessions">
      <header><h1>消息</h1><button class="plus" title="新建会话" onclick={()=>dialog='新建会话'}><Plus size={21}/></button></header>
      <label class="search"><Search size={17}/><input bind:this={search} bind:value={query} placeholder="搜索" />{#if query}<button onclick={()=>query=''}><X size={16}/></button>{:else}<kbd>⌘ K</kbd>{/if}</label>
      <div class="filters">{#each ['全部','未读','群聊'] as f}<button class:chosen={filter===f} onclick={()=>filter=f}>{f}</button>{/each}</div>
      <div class="list">
        {#each visible as c (c.id)}
          {@const last=c.messages.at(-1)}
          <button class="session" class:selected={current===c} onclick={()=>openChat(c)}>
            {@render avatar(c.id,46)}
            <span class="summary"><span class="row"><strong>{c.name}</strong>{#if c.pin}<Pin size={13} fill="currentColor" class="pin"/>{/if}<time>{last?.time||''}</time></span>
            <span class="row"><span class="snippet">{#if drafts[c.id]}<em>[草稿]</em> {drafts[c.id]}{:else if last}{c.id.startsWith('group') ? `${people[last.by]}：` : ''}{last.file ? (last.file.image?'[图片]':'[文件] '+last.file.name):last.text}{/if}</span>
              {#if c.muted}<BellOff size={15}/>{:else if c.unread}<b class="badge">{c.unread}</b>{/if}</span></span>
          </button>
        {:else}<p class="empty">{query?'未找到相关消息':'没有更多会话'}</p>{/each}
      </div>
    </aside>
    <main>
      <header class="chathead">
        <button class="icon back" title="返回" onclick={()=>mobileChat=false}><ArrowLeft/></button>
        <button class="chatname" onclick={()=>switchPanel('会话详情')}><h2>{current.name}</h2>{#if current.members.length>2}<span><Users size={16}/>{current.members.length}</span>{/if}</button>
        <div class="spacer"></div>
        {#if current.members.length>2}<button class="stack" title="查看群成员" onclick={()=>switchPanel('会话详情')}>{#each current.members.slice(0,3) as i}{@render avatar(`person${i}`,32)}{/each}<span>+{current.members.length-3}</span></button><i class="divider"></i>{/if}
        <button class="icon" title="查找聊天记录" onclick={()=>switchPanel('查找聊天记录')}><Search/></button>
        <button class="icon" title="发起语音通话" onclick={()=>previewMeeting(current.name+' · 语音通话')}><Phone/></button>
        <button class="icon" title="发起视频会议" onclick={()=>previewMeeting(current.name+' · 视频会议',true)}><Video/></button>
        <button class="icon" title="会话详情" onclick={()=>switchPanel('会话详情')}><Ellipsis/></button>
      </header>
      <div class="bodyrow"><section class="thread">
        {#if current.notice}<button class="notice" onclick={()=>dialog='群公告'}><Megaphone size={17}/><strong>群公告</strong><span>{current.notice}</span><ChevronRight size={16}/></button>{/if}
        <div class="history" bind:this={history}>
          {#key current.id}
          <div class="flow">
            {#if current.messages.length}<div class="today">{['昨天','周一'].includes(current.messages[0].time)?current.messages[0].time:'今天'}</div>{/if}
            {#each current.messages as m, index}
              <article class:mine={m.by===3} id={'msg-'+index}>
                <button class="face" onclick={()=>profile(m.by)} title={people[m.by]}>{@render avatar(`person${m.by}`,40)}</button>
                <div class="content">
                  <div class="meta">{#if m.by!==3}{people[m.by]}{/if}<time>{m.time}</time></div>
                  {#if m.text}<div class="bubble">{m.text}<button class="quick" title="点赞" onclick={()=>react(m)}><ThumbsUp size={15}/></button></div>{/if}
                  {#if m.file}{#if m.file.image}<button class="art" onclick={()=>m.file&&showFile(m.file)}><img src={m.file.url} alt={m.file.name}/></button>{:else}{@render fileCard(m.file)}{/if}{/if}
                  {#if m.likes}<button class="likes" class:liked={m.liked} onclick={()=>react(m)}><ThumbsUp size={14} fill="#ffcb43" color="#c18312"/>{m.likes}</button>{/if}
                </div>
              </article>
            {:else}<p class="empty">和{current.name}打个招呼吧</p>{/each}
          </div>
          {/key}
        </div>
        <div class="composer" class:expanded>
          {#if pending}<div class="pending"><Paperclip size={15}/>{pending.name}<button onclick={()=>delete attachments[current.id]}><X size={16}/></button></div>{/if}
          <button class="expand icon" title="切换输入框大小" onclick={()=>expanded=!expanded}>{#if expanded}<Minimize2/>{:else}<Maximize2/>{/if}</button>
          <textarea bind:this={editor} placeholder="输入消息，Shift + Enter 换行" value={drafts[current.id]||''} oninput={e=>drafts[current.id]=e.currentTarget.value} onkeydown={e=>{if(e.key==='Enter' && !e.isComposing && !e.shiftKey && (enterSend||e.ctrlKey||e.metaKey)){e.preventDefault();void send();}}}></textarea>
          <div class="tools">
            <button class="icon" title="表情" onclick={()=>pop('表情')}><Smile/></button>
            <button class="icon" title="提及成员" onclick={()=>pop('提及')}><AtSign/></button>
            <button class="icon" title="发送图片" onclick={()=>{if(!picker)return;picker.accept='image/*';picker.click()}}><Image/></button>
            <button class="icon" title="添加附件" onclick={()=>{if(!picker)return;picker.accept='';picker.click()}}><Paperclip/></button><input hidden type="file" bind:this={picker} onchange={attach}/>
            <i class="divider"></i><button class="ask" onclick={()=>dialog='问问吉吉'}><Cat size={22}/>问问吉吉</button>
            <div class="spacer"></div>
            <div class="send"><button onclick={send} title="发送"><Send size={16}/>发送</button><button title="发送快捷键" onclick={()=>pop('发送方式')}><ChevronDown size={16}/></button></div>
          </div>
          {#if menu}<button class="dismiss" aria-label="关闭菜单" onclick={()=>menu=''}></button><div class="popup" class:right={menu==='发送方式'}>
            {#if menu==='发送方式'}{#each ['Enter 发送','Ctrl / ⌘ + Enter 发送'] as label,i}<button onclick={()=>{enterSend=!i;menu=''}}>{label}{#if enterSend===!i}<Check size={15}/>{/if}</button>{/each}
            {:else if menu==='提及'}{#each current.members.filter(i=>i!==3) as i}<button onclick={()=>insert(`@${people[i]} `)}>{@render avatar(`person${i}`,24)}{people[i]}</button>{/each}
            {:else}<div class="faces">{#each ['(＾▽＾)','( •̀ᴗ•́ )و','( ˘͈ ᵕ ˘͈ )','(=^･ω･^=)','(￣▽￣)ノ','(⊙_⊙)'] as face}<button onclick={()=>insert(face)}>{face}</button>{/each}</div>{/if}
          </div>{/if}
        </div>
      </section>
      {#if panel}<aside class="panel"><header><h3>{panel}</h3><button class="icon" title="关闭" onclick={()=>panel=''}><X/></button></header>
        {#if panel==='会话详情'}
          <button class="entry" onclick={()=>current.pin=!current.pin}><Pin size={18}/>置顶会话<i class:on={current.pin}></i></button>
          <button class="entry" onclick={()=>current.muted=!current.muted}><BellOff size={18}/>消息免打扰<i class:on={current.muted}></i></button>
          <button class="entry" onclick={()=>switchPanel('会话文件')}><FolderClosed size={18}/>会话文件<ChevronRight size={17}/></button>
          <h4>成员 · {current.members.length}</h4>{@render contacts(current.members)}
        {:else if panel==='会话文件'}{#each files.filter(item=>item.from===current.name) as item}{@render fileCard(item.file)}{:else}<p class="empty">暂无文件</p>{/each}
        {:else}<label class="search"><Search size={17}/><input bind:value={term} placeholder="输入关键词"/></label>
          {#each current.messages as m,i}{#if (m.text+(m.file?.name||'')).includes(term)}<button class="result" onclick={()=>{panel='';document.getElementById('msg-'+i)?.scrollIntoView({block:'center'})}}><small>{people[m.by]} · {m.time}</small>{m.text||m.file?.name}</button>{/if}{/each}
        {/if}
      </aside>{/if}</div>
    </main>
  {:else}
    <section class="page"><div><h1>{page}</h1>
      {#if page==='通讯录'}<label class="search"><Search size={17}/><input bind:value={term} placeholder="搜索团队成员"/></label>{@render contacts(people.map((_,i)=>i))}
      {:else if page==='文件'}<label class="search"><Search size={17}/><input bind:value={term} placeholder="搜索文件"/></label>{#each files.filter(item=>item.file.name.includes(term)) as item}<h4>{item.from}</h4>{@render fileCard(item.file)}{:else}<p class="empty">没有相关文件</p>{/each}
      {:else}<div class="meetingIntro"><Video size={38}/><h2>快速会议</h2><button class="primary" onclick={()=>previewMeeting('陆远的快速会议',true)}>发起会议</button></div>
        <h3>加入会议</h3><div class="join"><input placeholder="输入 9 位会议号" maxlength="9" bind:value={meetingId}/><button class="primary" disabled={!/^\d{9}$/.test(meetingId)} onclick={()=>previewMeeting('会议 '+meetingId)}>加入</button></div>
      {/if}
    </div></section>
  {/if}
  {#if dialog}
    <div class="overlay">
      <button class="dismiss" aria-label="关闭" onclick={close}></button>
      <div role="dialog" aria-modal="true" aria-label={dialog} class="modal" class:wide={dialog==='文件预览'||dialog==='会议预览'}>
        <header><h3>{dialog}</h3><button class="icon" title="关闭" onclick={close}><X/></button></header>
        {#if dialog==='群公告'}<p>{current.notice}</p><button class="primary" onclick={()=>previewMeeting('新版设计评审',true)}>发起设计评审会议</button>
        {:else if dialog==='文件预览' && selected}
          {#if selected.image}<img class="large" src={selected.url} alt={selected.name}/>{:else if selected.name.endsWith('.pdf')}<object type="application/pdf" data={selected.url} width="100%" height="400" aria-label={selected.name}>可下载后查看</object>{/if}
          <div class="join"><strong>{selected.name}</strong><a class="primary" download={selected.name} href={selected.url}><Download size={16}/>下载</a></div>
        {:else if dialog==='设置'}
          <button class="entry" onclick={()=>compact=!compact}>紧凑会话列表<i class:on={compact}></i></button>
          <button class="entry" onclick={()=>enterSend=!enterSend}>按 Enter 发送消息<i class:on={enterSend}></i></button>
          <button class="entry" onclick={()=>dialog='关于吉吉协作'}><Cat size={24}/>关于吉吉协作<ChevronRight size={16}/></button>
        {:else if dialog==='关于吉吉协作'}<p>团队协作客户端 · 界面预览</p><small>示例会话仅在当前页面中交互，不会实际发送消息、传输文件或接入会议。</small><button class="entry" onclick={()=>dialog='开发者诊断'}>开发者诊断<ChevronRight size={16}/></button>
        {:else if dialog==='开发者诊断'}<p>本地交互预览 · 未连接原生传输服务</p><small>媒体采集：未启用<br/>文件传输：仅本地预览</small>
        {:else if dialog==='成员资料'}<div class="profile">{@render avatar(`person${person}`,86)}<h2>{people[person]}</h2><small>{jobs[person]} · 吉吉团队</small>
          {#if person!==3}<div class="join"><button class="primary" onclick={()=>direct(person)}>发消息</button><button class="secondary" onclick={()=>previewMeeting('与'+people[person]+'的会议',true)}>视频会议</button></div>{:else}<button class="secondary" onclick={()=>dialog='设置'}>个人设置</button>{/if}</div>
        {:else if dialog==='新建会话'}<label class="search"><Search size={17}/><input placeholder="搜索团队成员" bind:value={term}/></label>
          {#each people as name,i}{#if i!==3 && name.includes(term)}<button class="entry" onclick={()=>direct(i)}>{@render avatar(`person${i}`,36)}{name}<MessageCircleMore size={18}/></button>{/if}{/each}
        {:else if dialog==='会前检查'||dialog==='会议预览'}<h2>{meeting}</h2><div class="stage" class:camera>{@render avatar('person3',88)}<span>陆远 · {camera?'视频模式':'摄像头已关'}</span></div><small>交互预览，不会采集音视频或拨出通话。</small>
          <div class="join"><button class="secondary" onclick={()=>mic=!mic}>{#if mic}<Mic size={17}/>静音{:else}<MicOff size={17}/>解除静音{/if}</button><button class="secondary" onclick={()=>camera=!camera}>{#if camera}<Video size={17}/>关闭视频{:else}<VideoOff size={17}/>开启视频{/if}</button>
          {#if dialog==='会前检查'}<button class="primary" onclick={()=>dialog='会议预览'}>进入预览</button>{:else}<button class="leave primary" onclick={close}><PhoneOff size={17}/>离开</button>{/if}</div>
        {:else if dialog==='问问吉吉'}<div class="profile"><Cat size={60}/><h2>想了解这段会话的什么？</h2><small>本地演示 · 仅整理当前会话，不会上传消息</small></div>
          {#each ['回顾最近的消息','提取评审待办','帮我起草回复'] as q}<button class="entry" onclick={()=>ask(q)}>{q}<ArrowUpRight size={17}/></button>{/each}
          {#if answer}<p class="answer">{answer}</p><button class="primary" onclick={()=>{insert(answer);close()}}>插入输入框</button>{/if}
        {/if}
      </div>
    </div>
  {/if}
</div>
