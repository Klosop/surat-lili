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
  const context='letter-draft-v1', liveSlot=location.pathname.split('/').filter(Boolean)[0] || 'editor';
  const slot=location.pathname.endsWith('/parcels.html')?liveSlot+'-parcels':liveSlot;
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
    let bytes=await deadline(request(store=>store.get(slot)),2000);
    // Copy a previous draft on first visit, keeping all new saves separate.
    if(bytes===undefined&&slot!==liveSlot)bytes=await deadline(request(store=>store.get(liveSlot)),2000);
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
      }else await request(store=>slot===liveSlot?store.delete(slot):store.put(null,slot));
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
  'Ubah nama dan pesan untuk 27 hadiah. Pilih kotak untuk mencoba membuka hadiahnya.',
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
  add(group,'p','Bagian '+number+' / '+descriptions.length,'kicker');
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
  if(data.gifts.items.includes(object))el.dataset.gift=object.id;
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
  const libraryMedia=prints?[...kit.config.prints,...kit.config.memories,...kit.config.portraits].filter(m=>!m.video):kit.config[key];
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
  // Upgrade untouched starter photos and match existing notes by stable ID.
  const starter=kit.config, old=[0,4];
  data.prints=data.prints.map((print,i)=>{
    const previous=starter.memories[old[i]];
    const match=print.photo===previous.photo||
      (print.photo.startsWith('data:')&&print.title===previous.title&&
        print.photo.slice(0,96)===previous.photo.slice(0,96));
    return match&&JSON.stringify(print.frame)===JSON.stringify(previous.frame)?structuredClone(starter.prints[i]):print;
  });
  const gifts=data.gifts??=structuredClone(starter.gifts);
  if(gifts.items.length===18){
    for(const key of ['hint','done'])if(['Ada dua tas di meja, {name}. Mulai dari yang kecil?','I wish I could see your smile while opening every little thing.'].includes(gifts[key]))gifts[key]=starter.gifts[key];
    gifts.items=starter.gifts.items.map(item=>{
      const prior=gifts.items.find(g=>g.id===item.id);
      if(!prior)return structuredClone(item);
      if(['lens-1','lens-2'].includes(item.id)){
        const original=['Mata kamu udah cantik. Ini cuma tambahan pink sedikit.','Yang kedua, biar kamu punya cadangan.'];
        return {...item,note:original.includes(prior.note)?item.note:prior.note};
      }
      if(item.id==='pin-snow-pink'&&prior.note==='Kembarannya. Biar kiri kanan kebagian.')return structuredClone(item);
      return prior;
    });
  }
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
  const gifts=block('08 · Hadiah');
  field(gifts,'Judul halaman',data.gifts,'title',0,32);
  field(gifts,'Petunjuk di meja',data.gifts,'hint',2,90);
  field(gifts,'Setelah semua hadiah dibuka',data.gifts,'done',3,260);
  for(const [title,from,to] of [['Tas kecil · 2 baju',0,2],['Kotak merah muda · 18 hadiah',2,20],['Lima kotak CRYBABY',20,25],['Lili dan cincin',25,27]]){
    const group=add(gifts,'details');group.open=!from;
    add(group,'summary',title);
    for(const item of data.gifts.items.slice(from,to)){
      field(group,'Nama hadiah',item,'name',0,70);
      field(group,'Pesan kecil',item,'note',2,90);
    }
  }
  const promise=block('09 · Surat janji');
  field(promise,'Judul',data.promise,'title',0,55);
  field(promise,'Sebelum kotak dibuka',data.promise,'hint',2,130);
  field(promise,'Saat cincin muncul',data.promise,'reveal',2,180);
  field(promise,'Isi surat janji',data.promise,'text',8,10000);
  const choices=block('10 · Pertanyaan dan jawaban');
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
    (draft.gifts===undefined||strings(draft.gifts,['title','hint','done'])&&Array.isArray(draft.gifts.items)&&[18,kit.config.gifts.items.length].includes(draft.gifts.items.length)&&
      draft.gifts.items.every((item,i)=>strings(item,['name','note'])&&(item.id===kit.config.gifts.items[i].id||(draft.gifts.items.length===18&&i===4&&item.id==='pin-snow-lilac')))) &&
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
  const last=index===form.children.length-1;
  get('next').disabled=last;
  get('advance').textContent=last?'Kirim untuk finalisasi':form.children[index+1].dataset.title;
  get('advance').insertAdjacentHTML('beforeend',glyph(last?'send':'next'));
  desk.scrollTop=0;window.scrollTo(0,0);
  refreshView();
}
get('prev').onclick=()=>selectPart(chapter-1);
get('next').onclick=()=>selectPart(chapter+1);
get('sections').onchange=e=>selectPart(+e.target.value);
get('advance').onclick=()=>chapter===form.children.length-1?get('finish').click():selectPart(chapter+1);
function follow(el){
  const row=el.closest('.row');
  const index=Number(row?.dataset.index);
  detail=el.dataset.gift?{gift:el.dataset.gift}:el.dataset.petal!==undefined?{petal:+el.dataset.petal}:row?(chapter===2?index:{memory:index,flip:el.dataset.key==='caption'}):el.dataset.show;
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
const requestedView=new URLSearchParams(location.search).get('preview');
if(assets&&!handoff?.review&&['rooftop','gifts'].includes(requestedView)){
  requestAnimationFrame(()=>{
    if(requestedView==='gifts')selectPart(7);
    showView();
    if(requestedView==='rooftop')startFromRoof();
  });
}


message.remove();q('workspace').hidden=false;performance.mark('editor-ready');
})().catch(window.openingError);
