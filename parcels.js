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
