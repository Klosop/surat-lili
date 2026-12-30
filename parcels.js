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
