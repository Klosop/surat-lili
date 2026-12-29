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
      const response=await fetch(meta.url,{signal:controller.signal,credentials:'omit',referrerPolicy:'no-referrer'});
      if(!response.ok)throw Error('Media unavailable');
      const bytes=new Uint8Array(meta.size+28);
      if(response.body?.getReader){
        const reader=response.body.getReader();
        let offset=0;
        while(true){
          const {done,value}=await reader.read();
          if(done)break;
          bytes.set(value,offset);offset+=value.length;keepAlive();
        }
        if(offset!==bytes.length)throw Error('Incomplete download');
      }else bytes.set(new Uint8Array(await response.arrayBuffer()));
      const plain=await crypto.subtle.decrypt({
        name:'AES-GCM',iv:bytes.subarray(0,12),additionalData:new TextEncoder().encode('surat-media-v1:'+id)
      },key,bytes.subarray(12));
      if(id==='layout')return JSON.parse(new TextDecoder().decode(plain));
      const blob=new Blob([plain],{type:meta.type});
      return {blob,url:URL.createObjectURL(blob)};
    }finally{clearTimeout(timer);}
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
  // The preview can only request assets already declared by this letter.
  window.suratPreview={mount,has,preview};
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
  const handoff=delivery(kit.config,key,fragment);
  if(copy!==undefined){
    try{handoff.review=await handoff.unpack(copy);}
    catch{fail('Tautan draf tidak lengkap','Salin ulang tautan dari chat atau minta pengirim mengirim file draf.');}
  }
  const drafts=handoff.review?null:await localDrafts(kit.config,key,read);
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
async function localDrafts(initial,key,read){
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
    if(bytes)recovered=media(await read(bytes,context),true);
    status.textContent=setup;
  }catch{
    available=false;
    status.textContent=db?'Draf lama tidak terbaca. Simpan salinan sebelum menutup.':warn;
  }
  async function commit(id,source){
    try{
      if(source){
        const iv=crypto.getRandomValues(new Uint8Array(12));
        const plain=encoder.encode(JSON.stringify(media(source(),false)));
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
    if(item[prop]?.startsWith('data:')||assets?.has(item[prop])){
      if(prop==='photo') framing(row,item);
      else {
        const media=add(row,music?'audio':'video');
        media.controls=true;media.preload='metadata';media.playsInline=true;
        if(item.photo)sourceFor(media,'poster',item.photo);
        sourceFor(media,'src',item[prop]);
      }
      action(row,music?'Pakai musik contoh':'Pakai ilustrasi',()=>{
        if(music)item.src=kit.config.tracks[i%kit.config.tracks.length].src;
        else {item.photo='';delete item.video;delete item.frame;delete item.landscape;}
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
          delete item.landscape;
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
