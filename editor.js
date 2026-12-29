(async function(){'use strict';
// Network requests are independent of opening the editor and sending a draft.
function deadline(operation,ms){
  let timer;
  const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Timeout')),ms)});
  return Promise.race([operation,timeout]).finally(()=>clearTimeout(timer));
}
function mediaStore(files,key){
  const loading=new Map(),loaded=new Map(),failed=new Map(),bar=document.getElementById('mediaProgress');
  const label=bar.querySelector('span'),retry=bar.querySelector('button');
  const streaming=new Map();
  let finished=0;
  function update(){
    const count=loading.size;
    bar.hidden=!count&&!failed.size;
    retry.hidden=!failed.size;
    label.textContent=failed.size?failed.size+' file belum termuat.':
      'Memuat media '+finished+' / '+(finished+count)+'…';
  }
  async function readAsset(id){
    const controller=new AbortController();
    let timer;
    const keepAlive=()=>{
      clearTimeout(timer);
      timer=setTimeout(()=>controller.abort(),15000);
    };
    keepAlive();
    try{
      const meta=files[id];
      const size=meta.blockSize||meta.size;
      const bytes=new Uint8Array(meta.size+28*Math.ceil(meta.size/size));
      const parts=[];
      const feed={parts,listeners:new Set()};
      if(meta.blockSize)streaming.set(id,feed);
      const response=await fetch(meta.url,{signal:controller.signal,credentials:'omit',referrerPolicy:'no-referrer'});
      if(!response.ok)throw Error('Media unavailable');
      let have=0,at=0;
      async function receive(value){
        bytes.set(value,have);have+=value.length;keepAlive();
        while(at<meta.size){
          const n=Math.min(size,meta.size-at);
          const offset=at+parts.length*28;
          if(have<offset+n+28)break;
          const part=bytes.subarray(offset,offset+n+28);
          const context=meta.blockSize?['surat-video-v1',id,meta.version,meta.size,at].join(':'):'surat-media-v1:'+id;
          const chunk=await crypto.subtle.decrypt({
            name:'AES-GCM',iv:part.subarray(0,12),additionalData:new TextEncoder().encode(context)
          },key,part.subarray(12));
          parts.push(chunk);at+=n;
          for(const notify of feed.listeners)notify();
        }
      }
      if(response.body?.getReader){
        const reader=response.body.getReader();
        while(true){
          const {done,value}=await reader.read();
          if(done)break;
          await receive(value);
        }
      }else await receive(new Uint8Array(await response.arrayBuffer()));
      if(at!==meta.size||have!==bytes.length)throw Error('Incomplete download');
      if(id==='layout')return JSON.parse(new TextDecoder().decode(parts[0]));
      const blob=new Blob(parts,{type:meta.type});
      return {blob,url:URL.createObjectURL(blob)};
    }finally{clearTimeout(timer);streaming.delete(id);}
  }
  function acquire(id){
    if(loaded.has(id))return Promise.resolve(loaded.get(id));
    if(loading.has(id))return loading.get(id);
    if(!loading.size)finished=0;
    const job=readAsset(id).then(value=>{
      loaded.set(id,value);finished++;return value;
    }).finally(()=>{loading.delete(id);update();});
    loading.set(id,job);update();
    return job;
  }
  function apply(id,put){
    if(loaded.has(id)){put(loaded.get(id));return;}
    if(failed.has(id)){failed.get(id).add(put);return;}
    acquire(id).then(put,()=>{
      if(!failed.has(id))failed.set(id,new Set());
      failed.get(id).add(put);update();
    });
  }
  retry.onclick=()=>{
    const waiting=Array.from(failed.entries());failed.clear();
    for(const [id,list] of waiting)for(const put of list)apply(id,put);
    update();
  };
  const has=(id,type='')=>typeof id==='string'&&id.startsWith('sl-asset-')&&!!files[id]?.type.startsWith(type);
  function bind(el,field,id){
    const token='source'+field;
    if(!has(id)){delete el.dataset[token];el[field]=id;return;}
    el.dataset[token]=id;
    apply(id,value=>{
      if(el.dataset[token]===id&&el.isConnected)el[field]=value.url;
    });
  }
  function mount(container){
    for(const el of container.querySelectorAll('[data-pending-src],[data-pending-poster]')){
      for(const field of ['poster','src']){
        const attr='data-pending-'+field;
        if(!el.hasAttribute(attr))continue;
        const id=el.getAttribute(attr);el.removeAttribute(attr);
        if(el.tagName==='VIDEO'&&field==='src'&&window.IntersectionObserver){
          const observer=new IntersectionObserver(rows=>{
            if(rows.some(r=>r.isIntersecting)){observer.disconnect();bind(el,field,id);}
          },{rootMargin:'200px'});
          observer.observe(el);
        }else bind(el,field,id);
      }
    }
  }
  function preview(id,callback){apply(id,value=>callback(value.url));}
  // One fetch serves inline playback, the editor and the final standalone export.
  // Browsers without MediaSource receive the identical file as a Blob.
  function video(el,id,ready){
    const Media=el.ownerDocument.defaultView.MediaSource;
    let gone=false,stop;
    const useFile=()=>preview(id,url=>{
      if(gone)return;
      el.src=url;ready();
    });
    if(!loaded.has(id)&&files[id].mime&&Media?.isTypeSupported(files[id].mime)){
      const source=new Media();
      const url=URL.createObjectURL(source);
      let buffer,next=0,complete=false,closed=false;
      const transfer=acquire(id);
      const feed=streaming.get(id);
      stop=()=>{
        closed=true;URL.revokeObjectURL(url);
        feed?.listeners.delete(pump);
        buffer?.removeEventListener('updateend',pump);
        el.removeEventListener('error',fallback);
      };
      function fallback(){
        if(closed||gone)return;
        stop();useFile();
      }
      function pump(){
        if(closed||!buffer||buffer.updating||source.readyState!=='open')return;
        try{
          if(next<feed.parts.length)buffer.appendBuffer(feed.parts[next++]);
          else if(complete)source.endOfStream();
        }catch{fallback();}
      }
      feed?.listeners.add(pump);
      source.addEventListener('sourceopen',()=>{
        if(closed||buffer)return;
        try{
          buffer=source.addSourceBuffer(files[id].mime);
          buffer.addEventListener('updateend',pump);
          buffer.addEventListener('error',fallback,{once:true});
          pump();ready();
        }catch{fallback();}
      },{once:true});
      transfer.then(()=>{complete=true;pump();},fallback);
      el.addEventListener('error',fallback,{once:true});
      el.src=url;
    }else useFile();
    return ()=>{gone=true;stop?.();};
  }
  // The preview can only request assets already declared by this letter.
  window.suratPreview={mount,has,preview,video};
  function decorate(doc){
    const css=doc.getElementById('letter-style')?.textContent;
    if(!css?.includes('--sl-asset-'))return;
    const portrait=doc.defaultView.matchMedia('(max-aspect-ratio: 1/1)');
    const backgrounds=Array.from(css.matchAll(/#night\s*\{[^}]*var\(--(sl-asset-\d+),/g),m=>m[1]);
    const shown=new Set();
    function paint(id){
      if(!id||shown.has(id))return;
      shown.add(id);
      preview(id,url=>doc.documentElement.style.setProperty('--'+id,'url("'+url+'")'));
    }
    const background=()=>paint(backgrounds[portrait.matches?1:0]);
    background();
    portrait.addEventListener('change',background);
    const fallback=css.match(/span\.photo:where[^}]*var\(--(sl-asset-\d+),/)?.[1];
    const paintScene=()=>{
      if(doc.querySelector('.mail-art'))paint(css.match(/\.mail-art\s*\{[^}]*var\(--(sl-asset-\d+),/)?.[1]);
      if(doc.querySelector('.photo:not(.framed,.video-still)'))paint(fallback);
    };
    paintScene();
    new MutationObserver(paintScene).observe(doc.getElementById('stage'),{subtree:true,childList:true});
  }
  function layout(whenReady){
    apply('layout',template=>{
      const before=template.before.replace('<style>','<style id="letter-style">')
        .replace(/url\('(sl-asset-\d+)'\)/g,'var(--$1,none)')
        .replace('</head>','<script>window.letterAssets=parent.suratPreview;<\/script></head>');
      whenReady({before,after:template.after});
    });
  }
  async function inline(id){
    const {blob}=await acquire(id);
    return new Promise((resolve,reject)=>{
      const reader=new FileReader();
      reader.onload=()=>resolve(reader.result);reader.onerror=reject;
      reader.readAsDataURL(blob);
    });
  }
  async function exportLetter(source){
    const template=await acquire('layout');
    const refs=new Set((template.before+template.after).match(/sl-asset-\d+/g)||[]);
    const config={...source,memories:source.memories.map(m=>({...m}))};
    for(const entry of config.memories)for(const prop of ['photo','video'])if(has(entry[prop]))refs.add(entry[prop]);
    const encoded={};
    await Promise.all(Array.from(refs,id=>inline(id).then(value=>{encoded[id]=value})));
    for(const entry of config.memories)for(const prop of ['photo','video'])if(has(entry[prop]))entry[prop]=encoded[entry[prop]];
    const fill=text=>text.replace(/sl-asset-\d+/g,id=>encoded[id]);
    return {before:fill(template.before),after:fill(template.after),config};
  }
  return {has,mount,layout,decorate,exportLetter};
}

// The invitation key stays in the URL fragment. Published files contain no key.
const encoder = new TextEncoder();
const structuredClone=globalThis.structuredClone || (obj=>JSON.parse(JSON.stringify(obj)));
const message = document.getElementById('opening');
const q = id => document.getElementById(id);

function fail(title,detail){
  message.querySelector('h1').textContent=title;
  message.querySelector('p').textContent=detail;
  message.querySelector('button').hidden=false;
  message.querySelector('button').onclick=()=>location.reload();
  throw Error('The editor could not be opened.');
}

async function openEditor() {
  const [fragment,copy]=location.hash.slice(1).split('~');
  if(!/^[a-f0-9]{64}$/i.test(fragment)){
    fail('Tautan belum lengkap','Buka tautan editor yang dikirim kepadamu. Pastikan bagian setelah tanda # ikut tersalin.');
  }
  if(!crypto.subtle)fail('Buka di browser','Coba buka tautan lengkapnya di Safari atau Chrome lewat HTTPS.');
  const key=await crypto.subtle.importKey('raw',Uint8Array.from(fragment.match(/../g),v=>parseInt(v,16)),
    {name:'AES-GCM'},false,['decrypt','encrypt']);
  async function read(bytes,context){
    const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes.subarray(0,12),additionalData:encoder.encode(context)},
      key,bytes.subarray(12));
    return JSON.parse(new TextDecoder().decode(plain));
  }
  const content=Uint8Array.from(atob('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'),c=>c.charCodeAt(0));
  let kit;
  try{ kit=await read(content,'letter-kit-v2'); }
  catch{ fail('Surat belum bisa dibuka','Coba salin lagi tautan lengkapnya dari pesan yang kamu terima.'); }
  kit.assets=mediaStore(kit.files,key);
  // Old encrypted snapshots use the first six media positions as identifiers.
  // Keep that catalog independent of the current playback order.
  const catalog={...kit.config,memories:[...kit.config.memories].sort((a,b)=>Number(a.photo.slice(9))-Number(b.photo.slice(9)))};
  const handoff=delivery(catalog,key,fragment);
  if(copy!==undefined){
    try{handoff.review=await handoff.unpack(copy);}
    catch{fail('Tautan draf tidak lengkap','Salin ulang tautan dari chat atau minta pengirim mengirim file draf.');}
  }
  const drafts=handoff.review?null:await localDrafts(catalog,key,read,kit.config.memories);
  return {kit,drafts,handoff};
}

// A snapshot travels with the link or an attachment. Reuse the original media
// by index so changing a caption doesn't duplicate every screenshot and clip.
function delivery(initial,key,fragment){
  const plainContext=encoder.encode('surat-lili-review-v1');
  const convert=async(buffer,stream)=>new Uint8Array(await new Response(new Blob([buffer]).stream().pipeThrough(stream)).arrayBuffer());
  const pack=async source=>{
    const changed={};
    for(const field of Object.keys(initial)){
      if(field==='memories'){
        changed.memories=source.memories.map(item=>{
          const copy={...item};
          for(const name of ['video','photo']){
            if(!copy[name])continue;
            const i=initial.memories.findIndex(m=>m[name]===copy[name]);
            if(i>=0)copy[name]=i;
          }
          const original=initial.memories[copy.photo];
          if(original&&Number.isInteger(copy.photo)){
            for(const name of ['caption','title','art']){
              if(original[name]===copy[name])delete copy[name];
            }
          }
          return copy;
        });
      }else if(JSON.stringify(source[field])!==JSON.stringify(initial[field]))changed[field]=source[field];
    }
    let raw=encoder.encode(JSON.stringify(changed));
    const compact=!!window.CompressionStream&&raw.length<100000;
    if(compact)raw=await convert(raw,new CompressionStream('gzip'));
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const cipher=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:plainContext},key,raw);
    const sealed=new Uint8Array(13+cipher.byteLength);
    sealed[0]=Number(compact);sealed.set(iv,1);sealed.set(new Uint8Array(cipher),13);
    const parts=[];
    for(let i=0;i<sealed.length;i+=24576)parts.push(btoa(String.fromCharCode(...sealed.subarray(i,i+24576))));
    const encoded=parts.join('').replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
    const link=location.origin+location.pathname+'#'+fragment+'~'+encoded;
    const file=new File(['LILI1.',encoded],'Draf-Surat-Lili.txt',{type:'text/plain'});
    return {url:link.length<=4200?link:null,file};
  };
  const unpack=async encoded=>{
    const bytes=Uint8Array.from(atob(encoded.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
    let raw=await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes.slice(1,13),additionalData:plainContext},key,bytes.subarray(13));
    if(bytes[0]===1)raw=await convert(raw,new DecompressionStream('gzip'));
    const change=JSON.parse(new TextDecoder().decode(raw));
    const draft={...structuredClone(initial),...change};
    for(const item of draft.memories){
      if(Number.isInteger(item.photo)){
        for(const name of ['caption','title','art'])item[name]??=initial.memories[item.photo][name];
      }
      for(const field of ['video','photo']){
        if(Number.isInteger(item[field]))item[field]=initial.memories[item[field]][field];
      }
    }
    return draft;
  };
  return {pack,unpack};
}
// Only changed media needs a second copy in the local draft.
async function localDrafts(initial,key,read,album){
  const status=q('draft');
  status.hidden=false;
  const warn='Draf lokal tidak tersedia. Unduh atau kirim draf sebelum menutup.';
  const setup='Draf otomatis di browser ini';
  const context='letter-draft-v1', slot=location.pathname.split('/').filter(Boolean)[0] || 'editor';
  let db,recovered,available=true,revision=0,stored=0,timer;
  function request(operation){
    return new Promise((resolve,reject)=>{
      const tx=db.transaction('drafts','readwrite');
      const result=operation(tx.objectStore('drafts'));
      tx.oncomplete=()=>resolve(result.result);
      tx.onabort=tx.onerror=()=>reject(tx.error);
    });
  }
  function media(draft,unpack){
    return {...draft,memories:draft.memories.map(m=>{
      const copy={...m};
      for(const field of ['photo','video']){
        if(!copy[field])continue;
        if(unpack) {
          const index=copy[field]?.original;
          if(Number.isInteger(index))copy[field]=initial.memories[index][field];
        }else{
          const index=initial.memories.findIndex(source=>source[field]===copy[field]);
          if(index!==-1)copy[field]={original:index};
        }
      }
      return copy;
    })};
  }
  try{
    db=await deadline(new Promise((resolve,reject)=>{
      const open=indexedDB.open('surat-lili-v1',1);
      open.onupgradeneeded=()=>open.result.createObjectStore('drafts');
      open.onerror=open.onblocked=()=>reject(Error());
      open.onsuccess=()=>resolve(open.result);
    }),2000);
    const bytes=await deadline(request(store=>store.get(slot)),2000);
    if(bytes){
      const saved=await read(bytes,context);
      recovered=media(saved,true);
      // Upgrade only the former six-item starter album. Never reorder a custom
      // selection or re-add an item that has already been removed from this edition.
      if(!saved.albumVersion&&recovered.memories.length===6&&recovered.memories.every((m,i)=>m.photo===initial.memories[i].photo)){
        recovered.memories=album.map(m=>recovered.memories.find(old=>old.photo===m.photo)||structuredClone(m));
      }
      delete recovered.albumVersion;
    }
    status.textContent=setup;
  }catch{
    available=false;
    status.textContent=db?'Draf lama tidak terbaca. Simpan salinan sebelum menutup.':warn;
  }
  async function commit(id,source){
    try{
      if(source){
        const iv=crypto.getRandomValues(new Uint8Array(12));
        const plain=encoder.encode(JSON.stringify({...media(source(),false),albumVersion:2}));
        const buffer=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode(context)},key,plain);
        const bytes=new Uint8Array(12+buffer.byteLength);
        bytes.set(iv);bytes.set(new Uint8Array(buffer),12);
        if(id!==revision)return;
        await request(store=>store.put(bytes,slot));
      }else await request(store=>store.delete(slot));
      if(id===revision){
        stored=id;
        status.textContent=source?'Tersimpan di browser ini':setup;
      }
    }catch{
      if(id===revision)status.textContent=warn;
    }
  }
  function schedule(source){
    const id=++revision;
    if(!available)return;
    status.textContent='Menyimpan draf…';
    clearTimeout(timer);
    if(source)timer=setTimeout(()=>commit(id,source),500);
    else commit(id,null);
  }
  return {
    restore(valid){
      if(recovered&&valid(recovered)){
        status.textContent='Draf terakhir dibuka';
        const restored=recovered;recovered=null;return restored;
      }
    },
    schedule,
    saved:()=>available&&stored===revision,
    clear:()=>schedule(null)
  };
}

const {kit,drafts,handoff}=await openEditor();

let data=structuredClone(kit.config), dirty=false, saving=0, notice;
let chapter=0, detail, previewTimer, reviewing=false;
const descriptions=[
  'Isi nama panggilan dan pesan pembuka. Tekan “Dari awal” di pratinjau untuk melihat lili tumbuh.',
  'Tulis ucapan tahun barumu. Sisipkan satu harapan di balik kembang api.',
  'Susun lagu yang ingin kamu dengarkan berdua.',
  'Atur urutan foto dan video. Ceritamu akan muncul di bawah setiap kenangan.',
  'Tulis permintaan maaf dengan bahasamu sendiri.',
  'Setiap kenangan menambah satu bunga. Bunga terakhir menyimpan janjimu.',
  'Ketuk kotak di pratinjau untuk melihat cincin. Suratmu bisa dibaca setelah kotaknya terbuka.',
  'Kedua pilihan punya pesan sendiri. Jawabannya hanya muncul di perangkat penerima.'
];
const get=id=>document.getElementById(id);
const form=get('fields');
const assets=kit.assets;
function sourceFor(element,name,ref){
  if(assets?.has(ref))element.setAttribute('data-pending-'+name,ref);
  else element[name]=ref;
}
form.onsubmit=e=>e.preventDefault();
function edited(){
  dirty=true;
  if(!reviewing)drafts?.schedule(()=>data);
  clearTimeout(previewTimer);
  previewTimer=setTimeout(()=>refreshView(true),190);
}
function tell(message){
  clearTimeout(notice);
  get('status').textContent=message;
  notice=setTimeout(()=>get('status').textContent='',5000);
}
function add(parent,tag,text,cls){
  const el=document.createElement(tag);
  if(text!==undefined) el.textContent=text;
  if(cls) el.className=cls;
  parent.append(el);
  return el;
}
function action(parent,label,onClick) {
  const btn=add(parent,'button',label);
  btn.type='button';btn.onclick=onClick;return btn;
}
function block(title){
  const i=form.children.length;
  const group=add(form,'section');
  const [number,name]=title.split(' · ');
  group.dataset.title=name;
  const item=action(get('steps'),'',()=>selectPart(i));
  add(item,'span',number);item.append(name);
  add(get('sections'),'option',number+' · '+name).value=i;
  add(group,'p','Bagian '+number+' / 08','kicker');
  add(group,'h1',name);
  add(group,'p',descriptions[i],'info');
  return group;
}
function field(parent,label,object,key,rows=0,max=80,required=true) {
  const wrap=add(parent,'label',label);
  const el=add(wrap,rows?'textarea':'input');
  if(rows) el.rows=rows;
  el.maxLength=max;
  el.required=required;el.value=object[key]||'';
  el.dataset.key=key;
  if(object===data.promise)el.dataset.show=key==='reveal'?'ring':key==='text'?'letter':'';
  if(key==='wish')el.dataset.show='wish';
  if(object===data.yes||object===data.time)el.dataset.show=object===data.yes?'yes':'time';
  el.oninput=()=>{object[key]=el.value;follow(el);edited();};
  return el;
}
function note(section,heading,object,rows) {
  const parent=section || block(heading);
  field(parent,'Judul',object,'title',0,55);
  field(parent,'Isi pesan',object,'text',rows,10000);
}
function busy(change){
  saving+=change;
  get('finish').disabled=get('restart').disabled=get('load').disabled=get('preview').disabled=get('save').disabled=!!saving;
}
function framing(row, item) {
  const wrap=add(row,'div','','crop');
  const view=add(wrap,'div','','crop-preview');
  const img=add(view,'img');
  img.alt='Pratinjau bingkai foto';sourceFor(img,'src',item.photo);
  const panel=add(wrap,'div');
  const shape=add(add(panel,'label','Bingkai'),'select');
  add(shape,'option','Persegi').value='square';
  add(shape,'option','Mendatar').value='landscape';
  shape.value=item.landscape?'landscape':'square';
  shape.onchange=()=>{item.landscape=shape.value==='landscape';edited();refresh();};
  const frame=item.frame || [50,50,100];
  function refresh(){
    view.style.aspectRatio=item.landscape?'4 / 3':'1';
    img.style.objectPosition=img.style.transformOrigin=frame[0]+'% '+frame[1]+'%';
    img.style.transform='scale('+(frame[2]/100)+')';
  }
  ['Kiri ke kanan','Atas ke bawah','Perbesar'].forEach((title,i)=>{
    const range=add(add(panel,'label',title),'input');
    range.type='range';
    range.min=i===2?100:0;range.max=i===2?300:100;range.value=frame[i];
    range.oninput=()=>{frame[i]=Number(range.value);item.frame=frame;edited();refresh();};
  });
  refresh();
  add(row,'small','Perbesar dulu untuk menggeser foto ke dua arah.');
}
function collection(container,key,music) {
  const list=data[key];
  container.querySelectorAll('.row,.more').forEach(el=>el.remove());
  list.forEach((item,i)=>{
    const row=add(container,'div','','row');
    row.dataset.index=i;
    add(row,'b',(music?'Lagu ':'Kenangan ')+(i+1));
    field(row,music?'Judul lagu':'Judul kenangan',item,'title',0,music?45:24);
    if(music) field(row,'Artis atau keterangan',item,'artist',0,55);
    else field(row,'Cerita di balik kenangan',item,'caption',3,370);
    const file=add(add(row,'label',music?'Ganti musik (MP3)':'Ganti foto atau video (JPG, PNG, WebP, MP4)'),'input');
    file.type='file';file.accept=music?'audio/mpeg,.mp3':'image/png,image/webp,image/jpeg,video/mp4,.mp4';
    const prop=music?'src':item.video?'video':'photo';
    const render=()=>{edited();collection(container,key,music);};
    if(!music){
      const library=add(add(row,'label','Pilih dari koleksi kita'),'select');
      add(library,'option','Pilih foto atau video…').value='';
      kit.config.memories.forEach((m,j)=>{
        const option=add(library,'option',m.title+(m.video?' · video':''));
        option.value=j;
        option.selected=!!item.photo&&item.photo===m.photo;
      });
      library.onchange=()=>{
        if(library.value==='')return;
        const old=kit.config.memories.find(m=>m.photo===item.photo);
        const fresh=structuredClone(kit.config.memories[Number(library.value)]);
        for(const key of ['title','caption']){
          if(item[key]&&item[key]!==old?.[key])fresh[key]=item[key];
        }
        list[i]=fresh;detail={memory:i};render();
      };
    }
    if(item[prop]?.startsWith('data:')||assets?.has(item[prop])){
      if(prop==='photo') framing(row,item);
      else {
        const media=add(row,music?'audio':'video');
        media.controls=true;media.preload='metadata';media.playsInline=true;
        if(item.photo)sourceFor(media,'poster',item.photo);
        sourceFor(media,'src',item[prop]);
      }
      action(row,music?'Pakai musik contoh':'Pakai lili saja',()=>{
        if(music)item.src=kit.config.tracks[i%kit.config.tracks.length].src;
        else {item.photo='';delete item.video;delete item.frame;delete item.landscape;delete item.portrait;delete item.silent;}
        render();
      });
    }else if(music){
      add(row,'small','Musik contoh · '+kit.config.tracks.find(t=>t.src===item.src)?.title);
    }
    file.onchange=()=>{
      const f=file.files[0]; if(!f) return;
      if(!(music?/^audio\/mpeg$/:/^(image\/(jpeg|png|webp)|video\/mp4)$/).test(f.type)){
        tell('Format file belum didukung.');file.value='';return;
      }
      if(f.size>15*1024*1024){tell('Pilih file berukuran maksimal 15 MB.');file.value='';return;}
      const reader=new FileReader();
      busy(1);
      reader.onload=()=>{
        if(music)item.src=reader.result;
        else {
          delete item.frame;
          delete item.video;
          delete item.landscape;delete item.portrait;delete item.silent;
          item.photo='';
          if(f.type==='video/mp4')item.video=reader.result;
          else item.photo=reader.result;
        }
        render();
      };
      reader.onerror=()=>tell('File tidak bisa dibaca.');
      reader.onloadend=()=>busy(-1);
      reader.readAsDataURL(f);
    };
    function move(to){
      [list[i],list[to]]=[list[to],list[i]];
      render();
      container.querySelectorAll('.row')[to].scrollIntoView({block:'center'});
    }
    if(list.length>1){
      action(row,'↑ Naik',()=>move(i-1)).disabled=i===0;
      action(row,'↓ Turun',()=>move(i+1)).disabled=i===list.length-1;
      action(row,'Hapus '+(music?'lagu':'kenangan'),()=>{
        if(confirm('Hapus “'+(item.title||'item ini')+'” dari surat?')){ list.splice(i,1);render(); }
      });
    }
  });
  if(list.length<8){
    const addBtn=action(container,music?'+ Tambah lagu':'+ Tambah kenangan',()=>{
      const art=list.length%3;
      list.push(music?{title:'',artist:'',src:kit.config.tracks[art].src,art}:{title:'',caption:'',photo:'',art});
      edited();collection(container,key,music);
      container.querySelector('.row:last-of-type input').focus();
    });
    addBtn.className='more';
  }
  if(!container.hidden&&container===form.children[chapter])assets?.mount(container);
}
function populate() {
  form.replaceChildren();
  get('steps').replaceChildren();get('sections').replaceChildren();
  data.words={...kit.config.words,...data.words};
  data.promise={...kit.config.promise,...data.promise};
  const intro=block('01 · Sampul');
  const people=add(intro,'div','','two');
  field(people,'Panggilan untuknya',data,'recipient',0,20);
  field(people,'Tanda tangan',data,'sender',0,28);
  field(intro,'Pesan pembuka',data,'coverNote',2,150);
  const year=add(intro,'div','','two');
  field(year,'Ucapan',data.words,'greeting',0,32);
  field(year,'Tahun',data,'year',0,4).pattern='[0-9]{4}';
  const extra=add(intro,'details');
  add(extra,'summary','Sapaan, salam dan tombol');
  field(extra,'Sapaan sebelum nama',data.words,'salutation',0,18);
  field(extra,'Teks tombol buka surat',data.words,'open',0,25);
  field(extra,'Salam sebelum tanda tangan',data.words,'signoff',0,25);
  add(extra,'small','Tulis {name} untuk menyisipkan panggilan atau {from} untuk menyisipkan tanda tangan di dalam surat.');
  const greeting=block('02 · Surat tahun baru');
  note(greeting,'',data.newYear,9);
  field(greeting,'Judul harapan',data.words,'wish',0,32);
  field(greeting,'Harapan di balik kembang api',data,'wish',3,320);
  const tracks=block('03 · Playlist');
  field(tracks,'Judul halaman',data.words,'playlist',0,32);
  field(tracks,'Kalimat pembuka',data,'playlistNote',2,150);
  const link=field(tracks,'Link playlist Spotify (opsional)',data,'playlistUrl',0,1800,false);
  link.type='url';link.pattern='https://.+';
  add(tracks,'small','Link akan dibuka terpisah. Untuk pemutar musik di surat, gunakan lagu contoh atau file MP3 milikmu yang boleh dibagikan.');
  collection(tracks,'tracks',true);
  const memories=block('04 · Kenangan');
  field(memories,'Judul halaman',data.words,'memories',0,32);
  add(memories,'small','Pilih 1–8 foto atau video MP4, maksimal 15 MB per file. Setiap kenangan menambah satu lili. Bingkai hanya mengubah tampilan. Seluruh file yang kamu masukkan tetap tersimpan di surat, termasuk metadata jika ada.');
  collection(memories,'memories',false);
  note(null,'05 · Surat maaf',data.apology,8);
  const flowers=block('06 · Buket lili');
  field(flowers,'Judul halaman',data.words,'bouquet',0,32);
  field(flowers,'Pesan di atas buket',data,'flowers',2,200);
  const promise=block('07 · Surat janji');
  field(promise,'Judul',data.promise,'title',0,55);
  field(promise,'Sebelum kotak dibuka',data.promise,'hint',2,130);
  field(promise,'Saat cincin muncul',data.promise,'reveal',2,180);
  field(promise,'Isi surat janji',data.promise,'text',8,10000);
  const choices=block('08 · Pertanyaan dan jawaban');
  field(choices,'Pertanyaan',data,'question',0,60);
  add(choices,'h2','Kalau dimaafkan').style.marginTop='24px';
  field(choices,'Teks tombol pertama',data.words,'yes',0,32);
  note(choices,'',data.yes,4);
  add(choices,'h2','Kalau masih butuh waktu').style.marginTop='24px';
  field(choices,'Teks tombol kedua',data.words,'time',0,36);
  note(choices,'',data.time,4);
  selectPart(0);
}
function validate(draft) {
  const strings=(obj,keys)=>keys.every(k=>typeof obj?.[k]==='string');
  const group=(list,keys)=>Array.isArray(list)&&list.length>0&&list.length<=8&&
    list.every(row=>strings(row,keys)&&Number.isInteger(row.art)&&row.art>=0&&row.art<=2);
  return strings(draft,['recipient','sender','year','playlistNote','playlistUrl','coverNote','flowers','question','wish']) &&
    ['hint','reveal'].every(k=>draft.promise?.[k]===undefined||typeof draft.promise[k]==='string') &&
    (draft.words===undefined||strings(draft.words,Object.keys(kit.config.words))) &&
    ['newYear','apology','promise','yes','time'].every(name=>strings(draft[name],['title','text'])) &&
    group(draft.memories,['photo','caption','title']) &&
    draft.memories.every(m=>
      (!m.photo||assets?.has(m.photo,'image/')||/^data:image\/(jpeg|png|webp);base64,/.test(m.photo)) &&
      (m.video===undefined||assets?.has(m.video,'video/')||typeof m.video==='string'&&m.video.startsWith('data:video/mp4;base64,')) &&
      (m.frame===undefined||Array.isArray(m.frame)&&m.frame.length===3&&
        m.frame.every((v,i)=>Number.isFinite(v)&&(i===2?v>=100&&v<=300:v>=0&&v<=100)))) &&
    group(draft.tracks,['title','artist','src']) &&
    draft.tracks.every(t=>kit.config.tracks.some(defaultTrack=>t.src===defaultTrack.src)||t.src.startsWith('data:audio/mpeg;base64,'));
}
const icons={
 folder:'M2 19V5h7l2 3h11v11H2ZM3 11h18',
 eye:'M2 12Q12 -4 22 12Q12 28 2 12ZM15 12a3 3 0 1 1-6 0a3 3 0 1 1 6 0',
 send:'M3 10L21 3l-7 18-3-8-8-3ZM11 13 21 3',
 back:'M20 12H4m7-7-7 7 7 7',next:'M4 12h16m-7-7 7 7-7 7',
 reset:'M3 4v6h6M3 10a9 9 0 1 1 1.5 7',
 expand:'M4 10V4h6m4 0h6v6m0 4v6h-6m-4 0H4v-6',
 close:'M5 5l14 14M19 5 5 19',download:'M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4',
 link:'M10 14l4-4M9 9l4-4a4 4 0 0 1 6 6l-3 3M15 15l-4 4a4 4 0 0 1-6-6l3-3'
};
const glyph=name=>'<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="'+icons[name]+'"/></svg>';
for(const btn of document.querySelectorAll('[data-icon]'))btn.insertAdjacentHTML('afterbegin',glyph(btn.dataset.icon));
for(const btn of document.querySelectorAll('[data-close]'))btn.onclick=()=>btn.closest('dialog').close();
const screenPanel=get('screen'), frame=get('frame'), desk=get('desk');
const wide=matchMedia('(min-width:831px)');
let currentUrl, ready=false;
function selectPart(index){
  if(!form.children[index])return;
  chapter=index;detail=undefined;
  [...form.children].forEach((part,i)=>{
    part.hidden=i!==index;
    get('steps').children[i].toggleAttribute('aria-current',i===index);
  });
  get('sections').value=index;
  assets?.mount(form.children[index]);
  get('prev').disabled=!index;
  get('next').disabled=index===7;
  get('advance').textContent=index===7?'Kirim untuk finalisasi':form.children[index+1].dataset.title;
  get('advance').insertAdjacentHTML('beforeend',glyph(index===7?'send':'next'));
  desk.scrollTop=0;window.scrollTo(0,0);
  refreshView();
}
get('prev').onclick=()=>selectPart(chapter-1);
get('next').onclick=()=>selectPart(chapter+1);
get('sections').onchange=e=>selectPart(+e.target.value);
get('advance').onclick=()=>chapter===7?get('finish').click():selectPart(chapter+1);
function follow(el){
  const row=el.closest('.row');
  const index=Number(row?.dataset.index);
  detail=row?(chapter===2?index:{memory:index,flip:el.dataset.key==='caption'}):el.dataset.show;
}
form.addEventListener('focusin',event=>{
  follow(event.target);
  refreshView(false);
});
function checkForm(){
  const bad=form.querySelector(':invalid');
  if(bad){
    if(get('fileDialog').open)get('fileDialog').close();
    selectPart([...form.children].indexOf(bad.closest('section')));
    const parent=bad.closest('details');if(parent)parent.open=true;
    bad.focus();bad.reportValidity();return false;
  }
  return true;
}
function createLetter(template=kit,config=data){
  const value=JSON.stringify(config).replaceAll('<','\\u003c');
  return new Blob([template.before,value,template.after],{type:'text/html;charset=utf-8'});
}
let playOpening=false;
frame.onload=()=>{
  if(!frame.contentWindow?.previewLetter)return;
  ready=true;
  assets?.decorate(frame.contentDocument);
  if(currentUrl?.startsWith('blob:'))URL.revokeObjectURL(currentUrl);
  currentUrl=null;
  if(playOpening)startFromRoof();else refreshView();
};
function refreshView(typing=false){
  if(!wide.matches&&!screenPanel.classList.contains('full'))return;
  if(!ready){
    if(currentUrl)return;
    currentUrl='pending';
    const setup=template=>{
      if(!assets){
        // The offline file and its blob URL can have distinct opaque origins.
        // srcdoc inherits the editor origin and keeps the live preview accessible.
        frame.srcdoc=template.before+JSON.stringify(data).replaceAll('<','\\u003c')+template.after;
        return;
      }
      currentUrl=URL.createObjectURL(createLetter(template));
      frame.src=currentUrl;
    };
    if(assets)assets.layout(setup);else setup(kit);
    return;
  }
  // Pass only field data to the existing preview, keeping music and fonts loaded.
  const snapshot={...data,words:{...data.words},tracks:data.tracks.map(t=>({...t}))};
  frame.contentWindow.previewLetter(snapshot,chapter,detail,typing);
}
function showView(){
  document.querySelectorAll('#fields video,#fields audio').forEach(player=>player.pause());
  screenPanel.classList.add('full');
  document.querySelectorAll('header,nav,#desk,#reviewBanner').forEach(e=>e.inert=true);
  refreshView();get('closeView').focus({preventScroll:true});
}
function closeView(){
  playOpening=false;
  frame.contentDocument?.querySelectorAll('video,audio').forEach(m=>m.pause());
  screenPanel.classList.remove('full');
  document.querySelectorAll('header,nav,#desk,#reviewBanner').forEach(e=>e.inert=false);
  get('preview').focus({preventScroll:true});
  refreshView();
}
get('preview').onclick=get('enlarge').onclick=showView;
get('closeView').onclick=closeView;
function startFromRoof(){
  clearTimeout(previewTimer);
  playOpening=!ready;
  if(ready){
    frame.contentWindow.previewLetter(data,0,'intro');
    frame.focus({preventScroll:true});
  }
}
get('start').onclick=startFromRoof;
wide.addEventListener('change',()=>refreshView());
document.addEventListener('keydown',e=>{if(e.key==='Escape'&&screenPanel.classList.contains('full'))closeView()});
function download(blob,name){
  if(!blob)return;
  const url=URL.createObjectURL(blob);
  const a=add(document.body,'a');
  a.download=name;a.href=url;a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);
}
get('files').onclick=()=>get('fileDialog').showModal();
get('saveReview').onclick=get('save').onclick=async()=>{
  if(saving||!checkForm())return;
  get('fileDialog').close();
  busy(1);get('saveReview').disabled=true;
  try{
    const template=assets?await assets.exportLetter(structuredClone(data)):null;
    const file=template?createLetter(template,template.config):createLetter();
    download(file,'Surat-Tahun-Baru.html');
    if(!assets)dirty=false;
    tell('Surat-Tahun-Baru.html siap diunduh.');
  }catch{tell('Ada media yang belum termuat. Coba unduh lagi setelah koneksi stabil.');}
  finally{busy(-1);get('saveReview').disabled=false;}
};
function openDraft(incoming,review=false){
  if(!validate(incoming))throw Error('Invalid letter');
  data=incoming;dirty=false;reviewing=reviewing||review;
  if(reviewing){
    get('draft').textContent='Salinan untuk ditinjau';
    get('reviewBanner').hidden=false;
  }else drafts?.schedule(()=>data);
  populate();
}
get('load').onchange=async e=>{
  const file=e.target.files[0]; if(!file)return;
  e.target.value='';
  if(!confirm('Buka draf dari file yang dipilih di editor ini?'))return;
  busy(1);get('fileDialog').close();
  try{
    const contents=await file.text();
    if(handoff&&contents.startsWith('LILI1.')){
      openDraft(await handoff.unpack(contents.trim().slice(6)),true);
    }else{
      const tag='<script type="application/json" id="letter-data">';
      const start=contents.indexOf(tag);
      if(start<0)throw Error('No letter');
      openDraft(JSON.parse(contents.slice(start+tag.length,contents.indexOf('<\/script>',start))));
    }
    tell('Draf sudah terbuka.');
  }catch{tell('File tidak cocok. Buka file surat HTML atau gunakan tautan editor asli untuk draf terenkripsi.');}
  finally{busy(-1);}
};
get('restart').onclick=()=>{
  if(!confirm('Hapus perubahan di editor dan kembali ke versi awal? File yang sudah diunduh tetap ada.'))return;
  data=structuredClone(kit.config);populate();dirty=false;if(!reviewing)drafts?.clear();
  get('fileDialog').close();tell('Versi awal sudah terbuka.');
};
get('finish').onclick=async()=>{
  if(!checkForm())return;
  const copy=get('copy'),share=get('sendShare'),attachment=get('attachment'),method=get('method');
  copy.hidden=share.hidden=attachment.hidden=get('manual').hidden=true;
  get('privacy').textContent='';
  method.textContent='Menyiapkan salinan draf…';
  get('ship').showModal();
  let packet;
  try{packet=await handoff?.pack(data);}catch{
    method.textContent='Draf belum bisa dibuat. Coba lagi atau unduh surat HTML lewat menu File.';
    return;
  }
  const url=packet?.url;
  const sendFile=packet?.file||new File([createLetter()],'Surat-Tahun-Baru.html',{type:'text/html'});
  const payload=url?{title:'Surat Lili',text:'Draf suratku sudah siap untuk dicek.',url}:{files:[sendFile]};
  if(url){
    method.textContent='Salin tautan ini dan kirim lewat chat ke pembuat website. Tautan berisi salinan draf saat ini. Kalau ada perubahan lagi, kirim tautan baru.';
    copy.hidden=false;
    copy.textContent='Salin tautan draf';
    copy.onclick=async()=>{
      try{await navigator.clipboard.writeText(url);copy.textContent='Tersalin · tempel di chat';}
      catch{const input=get('manual');input.hidden=false;input.value=url;input.select();}
    };
    get('privacy').textContent='Siapa pun yang punya tautan ini bisa melihat dan mengedit salinan surat. Bagikan hanya ke pembuat website.';
  }else{
    method.textContent=packet?'Draf ini terlalu besar untuk tautan. Bagikan file draf lewat chat ke pembuat website atau unduh lalu kirim sebagai dokumen.':'Unduh surat HTML, lalu kirim file itu ke pembuat website lewat chat.';
    get('privacy').textContent=packet?'File ini terenkripsi. Pembuat website bisa membukanya lewat menu File di tautan editor awal.':'File HTML berisi semua media dan isi surat. Kirim lewat chat pribadi.';
  }
  attachment.hidden=false;
  attachment.textContent=packet?'Unduh file draf (.txt)':'Unduh surat HTML';
  attachment.onclick=()=>download(sendFile,sendFile.name);
  const canShare=navigator.share&&(url||navigator.canShare?.(payload));
  copy.classList.toggle('accent',!!url&&!canShare);
  attachment.classList.toggle('accent',!url&&!canShare);
  if(canShare){
    share.hidden=false;
    share.onclick=async()=>{
      try{await navigator.share(payload);}
      catch(e){if(e.name!=='AbortError')method.textContent='Bagikan secara manual lewat chat pribadi.';}
    };
  }
};
window.addEventListener('beforeunload',e=>{if(dirty&&(reviewing||!drafts?.saved())){e.preventDefault();e.returnValue=true;}});
if(drafts)data=drafts.restore(validate)||data;
if(handoff?.review){
  if(!validate(handoff.review))fail('Draf tidak cocok','Minta pengirim membuat tautan draf baru.');
  openDraft(handoff.review,true);
}else populate();
if(assets&&!handoff?.review&&new URLSearchParams(location.search).get('preview')==='rooftop'){
  requestAnimationFrame(()=>{
    showView();
    startFromRoof();
  });
}


message.remove();q('workspace').hidden=false;performance.mark('editor-ready');
})().catch(window.openingError);
