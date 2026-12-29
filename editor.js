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
    const media=[...config.memories,...config.prints,...config.portraits];
    for(const entry of media)for(const prop of ['photo','video'])if(has(entry[prop]))refs.add(entry[prop]);
    const encoded={};
    await Promise.all(Array.from(refs,id=>inline(id).then(value=>{encoded[id]=value})));
    for(const entry of media)for(const prop of ['photo','video'])if(has(entry[prop]))entry[prop]=encoded[entry[prop]];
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
  const catalog={...kit.config,memories:[...kit.config.memories,...kit.config.portraits.filter(m=>m.video)].sort((a,b)=>Number(a.photo.slice(9))-Number(b.photo.slice(9)))};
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
  'Susun kenangan kalian berdua. Ceritanya bisa disembunyikan tanpa dihapus.',
  'Foto dan videonya mengelilingi lili. Ketuk kelopak untuk membaca pesan di balik tiap panggilan.',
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
  add(group,'p','Bagian '+number+' / 09','kicker');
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
  if(object===data.apology&&key==='text')el.dataset.show='apology';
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
  const list=data[key],prints=key==='prints',portraits=key==='portraits';
  const libraryMedia=prints?[...kit.config.memories,...kit.config.portraits].filter(m=>!m.video):kit.config[key];
  const limit=prints?2:portraits?14:8;
  container.querySelectorAll('.row,.more').forEach(el=>el.remove());
  list.forEach((item,i)=>{
    const row=add(container,'div','','row');
    row.dataset.index=i;
    add(row,'b',(music?'Lagu ':prints?'Foto tahun baru ':portraits?'Potret ':'Kenangan ')+(i+1));
    if(!prints)field(row,music?'Judul lagu':portraits?'Nama foto atau video':'Judul kenangan',item,'title',0,music?45:24);
    if(music) field(row,'Artis atau keterangan',item,'artist',0,55);
    else if(key==='memories'){const input=field(row,'Cerita di balik kenangan (opsional)',item,'caption',3,370,false);input.parentNode.hidden=!data.showCaptions;}
    const file=add(add(row,'label',music?'Ganti musik (MP3)':prints?'Ganti foto (JPG, PNG, WebP)':'Ganti foto atau video (JPG, PNG, WebP, MP4)'),'input');
    file.type='file';file.accept=music?'audio/mpeg,.mp3':prints?'image/png,image/webp,image/jpeg':'image/png,image/webp,image/jpeg,video/mp4,.mp4';
    const prop=music?'src':item.video?'video':'photo';
    const render=()=>{edited();collection(container,key,music);};
    if(!music){
      const library=add(add(row,'label','Pilih dari koleksi kita'),'select');
      add(library,'option','Pilih foto atau video…').value='';
      libraryMedia.forEach((m,j)=>{
        const option=add(library,'option',m.title+(m.video?' · video':''));
        option.value=j;
        option.selected=!!item.photo&&item.photo===m.photo;
      });
      library.onchange=()=>{
        if(library.value==='')return;
        const old=libraryMedia.find(m=>m.photo===item.photo);
        const fresh=structuredClone(libraryMedia[Number(library.value)]);
        for(const key of ['title','caption']){
          if(item[key]&&item[key]!==old?.[key])fresh[key]=item[key];
        }
        list[i]=fresh;detail={memory:i};render();
      };
    }
    if(item[prop]?.startsWith('data:')||assets?.has(item[prop])){
      if(prop==='photo'&&portraits){const img=add(row,'img');sourceFor(img,'src',item.photo);img.style.cssText='width:100%;height:210px;object-fit:contain';img.alt=item.title;}
      else if(prop==='photo') framing(row,item);
      else {
        const media=add(row,music?'audio':'video');
        media.controls=true;media.preload='metadata';media.playsInline=true;
        if(item.photo)sourceFor(media,'poster',item.photo);
        sourceFor(media,'src',item[prop]);
      }
      if(!prints&&!portraits)action(row,music?'Pakai musik contoh':'Pakai lili saja',()=>{
        if(music)item.src=kit.config.tracks[i%kit.config.tracks.length].src;
        else {item.photo='';delete item.video;delete item.frame;delete item.landscape;delete item.portrait;delete item.silent;}
        render();
      });
    }else if(music){
      add(row,'small','Musik contoh · '+kit.config.tracks.find(t=>t.src===item.src)?.title);
    }
    file.onchange=()=>{
      const f=file.files[0]; if(!f) return;
      if((prints&&f.type==='video/mp4')||!(music?/^audio\/mpeg$/:/^(image\/(jpeg|png|webp)|video\/mp4)$/).test(f.type)){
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
          if(portraits)item.portrait=true;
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
      if(!prints)action(row,'Hapus '+(music?'lagu':'kenangan'),()=>{
        if(confirm('Hapus “'+(item.title||'item ini')+'” dari surat?')){ list.splice(i,1);render(); }
      });
    }
  });
  if(list.length<limit){
    const addBtn=action(container,music?'+ Tambah lagu':portraits?'+ Tambah potret':'+ Tambah kenangan',()=>{
      const art=list.length%3;
      list.push(portraits?{title:'Potret '+(list.length+1),caption:'',portrait:true,photo:kit.config.portraits[0].photo,art}:music?{title:'',artist:'',src:kit.config.tracks[art].src,art}:{title:'',caption:'',photo:'',art});
      edited();collection(container,key,music);
      container.querySelector('.row:last-of-type input').focus();
    });
    addBtn.className='more';
  }
  if(!container.hidden&&container===form.children[chapter])assets?.mount(container);
}
// Preserve edits from the six- and eight-item versions while moving the
// two original portrait videos out of the shared scrapbook.
function updateAlbum(){
  data.sky??=structuredClone(kit.config.sky);
  data.prints??=structuredClone(kit.config.prints);
  data.portraits??=structuredClone(kit.config.portraits);
  data.showCaptions??=false;
  const shared=[];
  for(const item of data.memories){
    const original=kit.config.portraits.find(m=>m.video&&item.video&&
      (m.video===item.video||m.photo===item.photo||
      (item.portrait&&item.silent&&item.video.startsWith('data:')&&m.title===item.title)));
    if(!original){shared.push(item);continue;}
    const i=data.portraits.findIndex(m=>m.video===original.video);
    if(i!==-1)data.portraits[i]=item;
    else if(data.portraits.length<14)data.portraits.push(item);
    else shared.push(item);
  }
  data.memories=shared.length?shared:structuredClone(kit.config.memories);
}
function populate() {
  updateAlbum();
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
  add(greeting,'h2','Dua foto di surat');collection(greeting,'prints',false);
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
  const toggle=add(add(memories,'label','Tampilkan cerita di bawah foto'),'input');
  toggle.type='checkbox';toggle.checked=data.showCaptions;toggle.style.width='auto';
  toggle.onchange=()=>{data.showCaptions=toggle.checked;collection(memories,'memories',false);edited();};
  collection(memories,'memories',false);
  const orbit=block('05 · Dunianya');
  field(orbit,'Judul halaman',data.sky,'title',0,55);
  field(orbit,'Pesan pembuka',data.sky,'text',2,180);
  const petals=add(orbit,'details');
  add(petals,'summary','Enam panggilan di kelopak lili');
  data.sky.names.forEach((petal,i)=>{
    for(const inp of [field(petals,'Panggilan '+(i+1),petal,'title',0,16),field(petals,'Pesan kecil',petal,'text',2,160)])inp.dataset.petal=i;
  });
  add(orbit,'small','Pilih hingga 14 foto atau video. Video baru tanpa foto sampul tampil sebagai bintang.');
  collection(orbit,'portraits',false);
  note(null,'06 · Surat maaf',data.apology,8);
  const flowers=block('07 · Buket lili');
  field(flowers,'Judul halaman',data.words,'bouquet',0,32);
  field(flowers,'Pesan di atas buket',data,'flowers',2,200);
  const promise=block('08 · Surat janji');
  field(promise,'Judul',data.promise,'title',0,55);
  field(promise,'Sebelum kotak dibuka',data.promise,'hint',2,130);
  field(promise,'Saat cincin muncul',data.promise,'reveal',2,180);
  field(promise,'Isi surat janji',data.promise,'text',8,10000);
  const choices=block('09 · Pertanyaan dan jawaban');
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
  const group=(list,keys,max=8)=>Array.isArray(list)&&list.length>0&&list.length<=max&&
    list.every(row=>strings(row,keys)&&Number.isInteger(row.art)&&row.art>=0&&row.art<=2);
  return strings(draft,['recipient','sender','year','playlistNote','playlistUrl','coverNote','flowers','question','wish']) &&
    ['hint','reveal'].every(k=>draft.promise?.[k]===undefined||typeof draft.promise[k]==='string') &&
    (draft.words===undefined||strings(draft.words,Object.keys(kit.config.words))) &&
    ['newYear','apology','promise','yes','time'].every(name=>strings(draft[name],['title','text'])) &&
    group(draft.memories,['photo','caption','title']) &&
    (draft.prints===undefined||group(draft.prints,['photo','caption','title'])&&draft.prints.length===2&&draft.prints.every(p=>!p.video)) &&
    (draft.showCaptions===undefined||typeof draft.showCaptions==='boolean') &&
    (draft.sky===undefined||strings(draft.sky,['title','text'])&&Array.isArray(draft.sky.names)&&draft.sky.names.length===6&&draft.sky.names.every(p=>strings(p,['title','text']))) &&
    (draft.portraits===undefined||group(draft.portraits,['photo','caption','title'],14)) &&
    [...draft.memories,...(draft.prints||[]),...(draft.portraits||[])].every(m=>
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
  get('next').disabled=index===8;
  get('advance').textContent=index===8?'Kirim untuk finalisasi':form.children[index+1].dataset.title;
  get('advance').insertAdjacentHTML('beforeend',glyph(index===8?'send':'next'));
  desk.scrollTop=0;window.scrollTo(0,0);
  refreshView();
}
get('prev').onclick=()=>selectPart(chapter-1);
get('next').onclick=()=>selectPart(chapter+1);
get('sections').onchange=e=>selectPart(+e.target.value);
get('advance').onclick=()=>chapter===8?get('finish').click():selectPart(chapter+1);
function follow(el){
  const row=el.closest('.row');
  const index=Number(row?.dataset.index);
  detail=el.dataset.petal!==undefined?{petal:+el.dataset.petal}:row?(chapter===2?index:{memory:index,flip:el.dataset.key==='caption'}):el.dataset.show;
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
