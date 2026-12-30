const formEntry=document.getElementById('invitation');
formEntry.addEventListener('submit',async event=>{
  event.preventDefault();
  const field=document.getElementById('privateLink');
  const error=document.getElementById('unlockHint');
  let link;
  try{link=new URL(field.value.trim())}catch{}
  if(link?.origin!=='https://klosop.github.io'||
     !/^\/surat-lili\/(?:index\.html|parcels\.html)?$/.test(link.pathname)||
     !/^#[a-f0-9]{64}(?:~[A-Za-z0-9_-]+)?$/i.test(link.hash)){
    error.textContent='Gunakan tautan pribadi yang lengkap, termasuk bagian setelah tanda #.';
    field.select();
    return;
  }
  field.value='';
  formEntry.hidden=true;
  const opening=document.getElementById('opening');
  opening.querySelector('h1').textContent='Membuka hadiah…';
  opening.querySelector('p').textContent='Menyiapkan suratmu.';
  try{await startReview(link.hash.slice(1))}catch{window.openingError()}
});