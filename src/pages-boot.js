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
  const content=Uint8Array.from(atob('__SEALED_PACKAGE__'),c=>c.charCodeAt(0));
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
