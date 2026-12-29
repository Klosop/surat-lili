// The invitation key stays in the URL fragment. Published files contain no key.
const encoder = new TextEncoder();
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
  const fragment=location.hash.slice(1);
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
  const packageName='letter.bin?v=937fdcb24e878eff';
  let content;
  try{
    const response=await fetch(packageName,{credentials:'omit',referrerPolicy:'no-referrer'});
    if(!response.ok)throw Error();
    content=new Uint8Array(await response.arrayBuffer());
  }catch{
    fail('Surat belum bisa dimuat','Periksa koneksi internetmu, lalu coba lagi.');
  }
  let kit;
  try{ kit=await read(content,'letter-kit-v1'); }
  catch{ fail('Surat belum bisa dibuka','Coba salin lagi tautan lengkapnya dari pesan yang kamu terima.'); }
  const drafts=await localDrafts(kit.config,key,read);
  q('instructions').textContent='Tautan ini khusus untukmu. Setelah selesai, kirim balik file HTML yang kamu unduh supaya suratnya bisa disiapkan untuk penerima.';
  return {kit,drafts};
}

// Only changed media needs a second copy in the local draft.
async function localDrafts(initial,key,read){
  const status=q('draft');
  status.hidden=false;
  const warn='Draf belum tersimpan. Pilih Simpan surat sebelum menutup halaman.';
  const setup='Draf otomatis tersimpan di browser ini saja.';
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
    db=await new Promise((resolve,reject)=>{
      const open=indexedDB.open('surat-lili-v1',1);
      open.onupgradeneeded=()=>open.result.createObjectStore('drafts');
      open.onerror=open.onblocked=()=>reject(Error());
      open.onsuccess=()=>resolve(open.result);
    });
    const bytes=await request(store=>store.get(slot));
    if(bytes)recovered=media(await read(bytes,context),true);
    status.textContent=setup;
  }catch{
    available=!!db;
    status.textContent=db?'Draf sebelumnya tidak terbaca. Versi awal dibuka.':warn;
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
        status.textContent=source?'Draf tersimpan di browser ini.':setup;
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
        status.textContent='Draf terakhirmu di browser ini sudah dibuka.';
        const restored=recovered;recovered=null;return restored;
      }
    },
    schedule,
    saved:()=>available&&stored===revision,
    clear:()=>schedule(null)
  };
}

const {kit,drafts}=await openEditor();

let data=structuredClone(kit.config), dirty=false, saving=0, notice;
const get=id=>document.getElementById(id);
const form=get('fields');
form.onsubmit=e=>e.preventDefault();
function edited(){
  dirty=true;
  drafts?.schedule(()=>data);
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
  const group=add(form,'details');
  add(group,'summary',title);
  return group;
}
function field(parent,label,object,key,rows=0,max=80,required=true) {
  const wrap=add(parent,'label',label);
  const el=add(wrap,rows?'textarea':'input');
  if(rows) el.rows=rows;
  el.maxLength=max;
  el.required=required;el.value=object[key]||'';
  el.oninput=()=>{object[key]=el.value;edited();};
  return el;
}
function note(section,heading,object,rows) {
  const parent=section || block(heading);
  field(parent,'Judul',object,'title',0,55);
  field(parent,'Isi pesan',object,'text',rows,10000);
}
function busy(change){
  saving+=change;
  get('restart').disabled=get('load').disabled=get('preview').disabled=get('save').disabled=!!saving;
}
function framing(row, item) {
  const wrap=add(row,'div','','crop');
  const view=add(wrap,'div','','crop-preview');
  const img=add(view,'img');
  img.alt='Pratinjau bingkai foto'; img.src=item.photo;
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
  add(row,'small','Perbesar dulu untuk menggeser foto ke dua arah. Playlist mengutamakan foto persegi untuk sampul lagu.');
}
function collection(container,key,music) {
  const list=data[key];
  container.querySelectorAll('.row,.more').forEach(el=>el.remove());
  list.forEach((item,i)=>{
    const row=add(container,'div','','row');
    add(row,'b',(music?'Lagu ':'Kenangan ')+(i+1));
    field(row,music?'Judul lagu':'Judul kenangan',item,'title',0,music?45:24);
    if(music) field(row,'Artis atau keterangan',item,'artist',0,55);
    else field(row,'Cerita di balik kenangan',item,'caption',3,370);
    const file=add(add(row,'label',music?'Ganti musik (MP3)':'Ganti foto atau video (JPG, PNG, WebP, MP4)'),'input');
    file.type='file';file.accept=music?'audio/mpeg,.mp3':'image/png,image/webp,image/jpeg,video/mp4,.mp4';
    const prop=music?'src':item.video?'video':'photo';
    const render=()=>{edited();collection(container,key,music);};
    if(item[prop]?.startsWith('data:')){
      if(prop==='photo') framing(row,item);
      else {
        const media=add(row,music?'audio':'video');
        media.controls=true;media.preload='metadata';media.playsInline=true;
        if(item.photo)media.poster=item.photo;
        media.src=item[prop];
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
}
function populate() {
  form.replaceChildren();
  data.words={...kit.config.words,...data.words};
  const intro=block('01 · Sampul');
  intro.open=true;
  field(intro,'Panggilan di sampul',data,'recipient',0,20);
  field(intro,'Tanda tangan',data,'sender',0,28);
  field(intro,'Tahun',data,'year',0,4).pattern='[0-9]{4}';
  field(intro,'Pesan pembuka',data,'coverNote',2,150);
  field(intro,'Ucapan di atas sampul',data.words,'greeting',0,32);
  field(intro,'Sapaan sebelum nama',data.words,'salutation',0,18);
  field(intro,'Teks tombol amplop',data.words,'open',0,25);
  field(intro,'Salam sebelum tanda tangan',data.words,'signoff',0,25);
  add(intro,'small','Tulis {name} untuk menyisipkan panggilan atau {from} untuk menyisipkan tanda tangan di dalam surat.');
  const greeting=block('02 · Surat tahun baru');
  note(greeting,'',data.newYear,9);
  field(greeting,'Judul harapan',data.words,'wish',0,32);
  field(greeting,'Harapan di balik bintang',data,'wish',3,320);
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
  note(null,'07 · Surat janji',data.promise,8);
  const choices=block('08 · Pertanyaan dan jawaban');
  field(choices,'Pertanyaan',data,'question',0,60);
  add(choices,'h2','Kalau dimaafkan').style.marginTop='24px';
  field(choices,'Teks tombol pertama',data.words,'yes',0,32);
  note(choices,'',data.yes,4);
  add(choices,'h2','Kalau masih butuh waktu').style.marginTop='24px';
  field(choices,'Teks tombol kedua',data.words,'time',0,36);
  note(choices,'',data.time,4);
}
function createLetter() {
  const invalid=form.querySelector(':invalid');
  if(invalid){
    invalid.closest('details').open=true;
    invalid.focus();
    invalid.reportValidity();
    return null;
  }
  // The entire configuration is inert JSON, even with quotes or HTML in the letter.
  const value=JSON.stringify(data).replaceAll('<','\\u003c');
  return new Blob([kit.before,value,kit.after],{type:'text/html;charset=utf-8'});
}
get('save').onclick=()=>{
  const file=createLetter();if(!file)return;
  const url=URL.createObjectURL(file);
  const a=add(document.body,'a');
  a.download='Surat-Tahun-Baru.html';a.href=url;a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),60000);
  dirty=false;
  tell('Cek folder unduhanmu. Kirim file Surat-Tahun-Baru.html kalau sudah siap.');
};
const look=get('look'), preview=look.querySelector('iframe');
get('preview').onclick=()=>{
  const file=createLetter();if(!file)return;
  document.querySelectorAll('#fields video,#fields audio').forEach(el=>el.pause());
  preview.src=URL.createObjectURL(file);
  look.showModal();
};
look.onclose=()=>{
  URL.revokeObjectURL(preview.src);
  preview.removeAttribute('src');
};
function validate(draft) {
  const strings=(obj,keys)=>keys.every(k=>typeof obj?.[k]==='string');
  const group=(list,keys)=>Array.isArray(list)&&list.length>0&&list.length<=8&&
    list.every(row=>strings(row,keys)&&Number.isInteger(row.art)&&row.art>=0&&row.art<=2);
  return strings(draft,['recipient','sender','year','playlistNote','playlistUrl','coverNote','flowers','question','wish']) &&
    (draft.words===undefined||strings(draft.words,Object.keys(kit.config.words))) &&
    ['newYear','apology','promise','yes','time'].every(name=>strings(draft[name],['title','text'])) &&
    group(draft.memories,['photo','caption','title']) &&
    draft.memories.every(m=>
      (!m.photo||/^data:image\/(jpeg|png|webp);base64,/.test(m.photo)) &&
      (m.video===undefined||typeof m.video==='string'&&m.video.startsWith('data:video/mp4;base64,')) &&
      (m.frame===undefined||Array.isArray(m.frame)&&m.frame.length===3&&
        m.frame.every((v,i)=>Number.isFinite(v)&&(i===2?v>=100&&v<=300:v>=0&&v<=100)))) &&
    group(draft.tracks,['title','artist','src']) &&
    draft.tracks.every(t=>kit.config.tracks.some(defaultTrack=>t.src===defaultTrack.src)||t.src.startsWith('data:audio/mpeg;base64,'));
}
get('load').onchange=async e=>{
  const file=e.target.files[0]; if(!file) return;
  e.target.value='';
  if(dirty&&!confirm('Ganti perubahan yang belum disimpan dengan isi file ini?')) return;
  busy(1);
  try {
    const contents=await file.text();
    const tag='<script type="application/json" id="letter-data">';
    const start=contents.indexOf(tag);
    const draft=JSON.parse(contents.slice(start+tag.length,contents.indexOf('<\/script>',start)));
    if(start<0 || !validate(draft)) throw new Error('Invalid letter');
    data=draft;populate();dirty=false;drafts?.schedule(()=>data);tell('Suratmu sudah terbuka di editor.');
  } catch {tell('Pilih file HTML surat yang sebelumnya disimpan dari editor ini.');}
  finally {busy(-1);}
};
get('restart').onclick=()=>{
  if(!confirm('Hapus perubahan di editor dan kembali ke versi awal? File yang sudah diunduh tetap ada.'))return;
  data=structuredClone(kit.config);populate();dirty=false;drafts?.clear();
  tell('Versi awal sudah terbuka.');
};
window.addEventListener('beforeunload',event=>{if(dirty&&!drafts?.saved()){event.preventDefault();event.returnValue=true;}});
if(drafts) data=drafts.restore(validate)||data;
populate();

message.remove();q('workspace').hidden=false;
