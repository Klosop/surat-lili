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
  const content=Uint8Array.from(atob('hqDuOzdAkKi2HLW+kitp/SBWJRxHDjhBIMEjyfCkyLgw4dO+phHl0Hct6w4vp9e8V5/+cz/NViFRFO0IoQWAZ8NHV/6g7qwZls6rN9JQo1JpknB7rrwOR/E3p5ch0MbvUobvN6cCqt7uN4idC/fuJujZQ2IuGdwnQFFZ0J+c/EdF2qPluixPxU5Ee9aPf+4CKstTCML07w6f8O6Nwd9ilENmLPvbNyDbtFSxrPX3QcQdtRn7p6Y9a4fk0Fk9w5Hqy3hkMKPrpMTbzLsJVGilbjrkt+QT8KgXVQuYhQE6Qopz+XQzkMO6pvRdrOt8xP8DW1BVyOKSKKt2xVPurZy9p6badekDGW/KKypz9jmgLWQWCO9BSh82RGtfNC9dQTcPLUu6Mkoc5qWFKFxfhIDCUu6ARjRDNnKb8SWp/3Q6T19crB5gCPGpFWvQJpBrVIbLs6wee5G3cNk5gY/atZFQl3pKwParkh+4xNp59g7hZydvTnyHhbp8rv2yr+HgaMQRK3T3i+Q/KtCXGVFCjWpZqJiEZxFTo7ZrLDF7VfBB8FoxpcHOm/DpBMwyFbi/smuGSlnr/dWo2E+bxHOhAmS3jaK4p/9LT+E2uKDdx2dQYLiy/dgePFDZXkmAPkO+0it8RhDdmNrQ/BJY9mqY4gZhiIc7nnmk4j0XOagT1aVDdeatZisiNOkk/y7bW4r4Merl8zxi5SEVG167DDGWa768btkFCH1uERkS7wz9fQ3/hED18o6+wVQq0TGSL1XgjVAnhgsmXUzjzwNLp7A+YxAqrHbqZ/gP19yqrRuCaeM+6SLUecMntqfoYyddbobexrmH3Xz9gWaAgq8lOGIgLmzYaZDpPR1d4NT2u2bk3W9jHGF4DNozR4ubipRjK+riWgu0h+PKgbt90NuoGSz2H/nfrrpScBRZedunu7Umm8iistI4AJFnulXheHt9LX8jG81TwwIwX6nZyQAP0AOV6RH4ENcNZ4aqGR21S4wLSamU+z6j2cuN27ZS0UVWZDRXlamd2RqmEBklkpYL69Ec8CXK4EA8LrEcY0klHFX++vXkK3PXBODvgKW+vuzruZQFoJp2eeb94hgfDHCitdKCqiub5/2AuBTxvKm51rlCJgxQ8VnQIFJMhe7bgtzC3Wx4s58XuZC+JhLKiB1vCAYX1vaACEFYzCQx8cpBKPFwmiUc3I+UeuExGCmaCn05OZfkChrpg5XZZV1nfu7FjE8f0sdIjFo+hSJHDrsbd1PZlLahZV2+Qn7hmRaO6Sz/95DvaVd87I00NYbiTPolWSBMBOusoEU4saI260RObKSXE924IcMrukwpd04Yj3pFlsJlluNrD6aHUg64AM2UHaZz0cMuTLU4basW4fpKsaZKjWHoHtHiBg1eqL3PBJa+TEB5S3qeLx2U4Ye0+8XJ/sUaSnB37LIxWvHnWV3OMC7HV5dZ3RGekJjY8lOeTwIlYG3jNZWW9J2XnWRgGO3mk7wIbRQjpFohvJTL8b0ydAljQgyfqAUO9qaSzVFuMm9zACsi9bjn+oCZDAwKwFOQ8DdnYhiDAPl/aIZItmaTQS1EaO/1zC0t8sjvJI4fXptvIh2O64WoxY+V6hC9fpxHfgGMjkln6Ef3R6lE4fvc8wNKgon/xzXnvO+Km67TaIJsLL1VSuVb01N4fgBNXBjAZvTy8Ku27Z15KJ/8/BqIJJ7rLJ3vq8QeTJMzNVRXROnRp7Ah63qdu3cxsAzQubXdQa1SSiCD1IDRfmbOdXmrxouaLeLw6SRPzLZyBvW4a0hC12c/aAKlJTHvDN9Zn4FZTwPMg4nusHzWa0JZ/naPzbAHXC42SADkvD9H3Uamt6uVn3xeddAg6QgbRJFcJiT8SWAfkIwQSDr3KsMRpkQdi7CI5vk0Fhc6Q9VbGaGFAfDsz1eTY/8OHyykTkhTycnLl95f97TGDopaDwaY7m3i7fYXQ78qqfhJlNdpFMufGuddaI/JNCluSa1GahEXjBz//VYPwJydSj9M0W3dVJx2LInX7utG4gs7tZi+2+kj0OHhlTNYb9nq0Sd/bpXfXw+p6sdeY0sbQXm5M/r4uGzsPpKsqTYvtcLni3SGqENNtJejxgl/A5/Dl2BpkeU7+ypM591TZyX9Kk7RreNyW5fZuyGSt2xaZEty0neHcMT8mRtS8gO0cj7Uu5GECaIaNKn+X5mwvleIhIUEvUy3CQu6bfj6/ISTVTC7fL6odETqTsvL1UQHgs8LdyGgogXQtN7TmwdmGV0vz2rPSlV1P0ECTyk1yr6Rdl40GjAr3CE1fGeHyzIbYyqjLuH9jrLX8B67ciDiDY0698AZnGBUVjuoeRVJWyfxMbjY3ZO5GsMnCstrFoz5VfVlLtn7THS1+xqvRyvK9WYTuY20aJbhk8kpFtnWVP9QDZqA9G72TZ+gerYyjfP1UEsSiDPD8fc7j3jvrALnIlho4KcERWCBqzsrec0zqJ+i5vFutk2CLUFu7JrD8oZneD6FThiUGifR5tAGlfsOh5pPJBwpOTJDu4IAXpvLUtGibVMvWPocsJPcsUCBIuBBeHmi7EMwOONThinR50I3UAN8c2xID4F4CooCLj2NDofTeg/29DVJs2x4B7odaj6FVda63O6Ps7lUj2e/6yFymcvNkJkdUixNbthTRzBmO8k2nprKeukzcOc+AT29cF38Ll0gVlJYIYVEFXiq7SJIQCz/kNa3jlyRX9viKB+cAOned3AaTASQPEqA9bZifWE83ij0VoMBw7GczyuT6AOS2X2QeVtA1D3o2PHk5+qThmR2Q+/W6fqFv51pMEwJfzXbNNYLfC2r0WA6wOAQvMJAtyCxtikQJsmi10enQOhc8dNs0yyZtoMtGQC0GFIWO8Li902TuYJMCPkO8xOOVa5fvJnjrwu0HoJK0BNBxUt/XhR3OWkH9NRkKTnWzHCiN2sZ6+OjZ6XudAaTGphX10whtX1EgnnmUhO5o6eSBGQImX0vhXucVSc8jY0H5IAsjp7VmphjlUsrjoNYjtVjBIIuXdW/vM60xLYly2DQy/FKEB3LvhPyOxDOGuf3U7xq3tJlcHaIJPjVo7pyQBz8/hKEDrtze3G0OEtDK1ZsvQYsSbc4wLDnBw6fO0QPImtjg9mGIv/0vg52RgX/DJCZ1q08USOudPu2M8NgWaJt7MBfAKSwUjR62MVDBhmIWtHHk1KDKJOPOrQqXiFkuqUoNe4xc4d0wsQzAQZ6K3WMXyKzQsT5PZjVL8ZVJuQLysib26lTkBfRUGAJTrEUqYJliM2y7o/PRODI6Yc/PGdw3z5vCUvo5nefqp0W1s9iNROCQLSGD9fPM7I5ePVcJ1XIR0jbmuHvjtZzl5In0/ola1Jw1owbWWiQXxfq5/CeamBUgEM9rEV8/BOBpqLOzMT8ogflm4hxa7STkeoGQiZ/cLLF2RIUP3D1E+CM1krHLPOgZL6mAxRInST9NOBiSi+XxICfSXIBmDTo8eKjG7LmyRX6NSo4twmB4Dv1a8Ogobi9wQF4UElPI8DfiaDnz49dIuMOQRfScFrvACPJN99iTiifxB7KRYQwcSJt9tbVZ+NzNljcoX964awt8GneoslQgCGRhts/tRJfgT2BaNgj8bUtoxXe4hb0Gb9nrrNL6knOlc7Mt6phL95reo8z1DOt/0izQBatTUBgJdiKudb+p4RTUGofjDdNB6YcxY6m9G9gF/KKKafSGE88yvl4cb+2cNDNlfrR+eHi6ygyZdAgndGx6U/EbPAWpA2K3NeMVYdVUO3oBqCyEKeC/DQ3KVppSJ9GWLIMg5DoCRxWr0bbfy/GjF9Ez7wzGhqcx0DqxhH9g5UkNqyiOuIlZjsGH0SI5u4QlXePCT/yK65qh4oe1R/c5897HqDxNEjnmYpnHriFZokUbULExtyDjwQhr6X7i03YG73Yj0dCMzQsDvp0hPRdorvGB1QJixVAjA/ehCuzNcPAzhPzVvwY0OD7DS58m0COJ+5On7bgJIyhe8JeaGVzbTtTaNjf1ooVTiBCbmd14vmrZ7LEU/pRJQrdEYeUBZogz3KJCSD3ld/zN5sQ5sD1NiuqiI0Sx7PEDlCj8hELTWvBsE8mJZP7oOfes31RUHF7hiZrX9NfzjJdG0QspYoAWCKdlFViawvPYtvO6rX9f4h3SUm1nw9SoojfM2mtOE98DMBVOwuNDJe3jqNolPcfVIgtf+gqReCobANLX/Gtiot2KaSJnOL2NyUwkCMXqWMF1iIP92K1B88kU1300mZwuIDt5LVbzZWeBjtOVVl+i8UY4uEy9U6cgtcVA2l0YTFMnklddFy4dxFL8Mv7ByfHYb0Z18wShcaZVRTOKgTZodS0jrnQzsx7v5Qvlp5CKqa3zqQ4IQeuyMZc82fE8G5+azmIJib82BTDGsSYtlSg8k7NfyqAQ7A5hyKIuYrK+Cf3U6T9sM2S22rhusH9H8vp07hIdJC/kbBUXRfXTq5aMVvkqeboNqZHw4XydsLt4IP8XkPrHi4GzGNBcDmzao56uGB+bbBCcuv85Wlsa0sXeOjTUN1XXX3cWgAc8i3dvG7oLwZvvCM75Vb7OhcGtLe/LrZscxrYCu+Gawr/Ky29e6IIiFygAQT/wRQ0XohaPkV5iR9H30DYb3LiEcR8ljDGnUesVgzl/D45XQpp40o6p6oAkd3cBysBBAkQoOzhegXJPq2nlL4dXpTbiRjTboJg4WNwI4AJkfmAOtlq+peGLEpkbliJVWNihEvHGLQmhl6tuYiPjHM1TnNAgR17mgO9phd9jbvAg91EP+gcYz1Fv8kEWia2Yiswdbc+c11TXKUh9y5fcgrSUe2+ZpHurC2EnxUn7AGc1zT0ms6ldD+HHk68gOfXeSwZ6Af6rSmu+1/ZMIMLYGYYnc9+AMy3JSONYq2MI6eiTYlWPhcMRWrSHs7N/f7zNimDM5HwsQSxBJviOkHkWDZ3SdrLl4jRbaXS5qRliUYApKzpI4uteUQksCPa0lPjFMyXjEJEB1K1B4iIlSDoX5VeiDGm+TndzupX7+igUMZTfUn+MlayLjKgZcr1zur7q6gQFzb5DO7B315zhDmjx8ZxefGtFKH+lmZfmud55wNLpB6VYaQOfJzxDFjBMRfq2dinkumPuNBa1krlSgdrgv0Pl1/tkAJs8uOvpEEBSnWhd+dI8sSM0LCG6kCxTS529bWQ8i+eEPKvH01OTacF9CGu9K3XfXptunh9SzI902fVwkraz2kJ+YIkufc2jz23M2oCFiB5gUdfTxvTcaZyYJ41i3x74+9HwbQZK3pmJTkJ2GaFTFqTWv4Jqb0tASAkQRY0xAH5exAke/MyrsxZmcve6EKs/i8/z3qz2wJbWsF6PyZQUAeYt4rSdXgqjD0m3TeBiY3MVYn0cdKYtKXJd4io5b9cWp+TrsjX7O85RLTyOWPkMpeTqHjF1udH/+CqOVK2gNMQiXptQJOvMjX+iE9O6gg+NEQYJo3OkjDYdza3CrYKHlkmCl8NZsVXLMBDFJqavOOY8c+GSWVRwz/uFqlSz5YLPXfYKEozskE9X3AHpDRXk9YUN2d/ieJMVVVgPYdkD+o556R9RZ5gSETi/BwYGIgH5RV4f2CHk2HczLpG1OfJekigf/z6e4NO2FO7IfIEF9CMZxs5a+UQZKn0Uhnpt/O8lB7tv01ncSyF+1aXBXlouTP/YojHPVWsO0d0Ic0E71lbXGCSEa6ScuY3eV+8eKbxvhyO6MxbAh2UEI+ou9WwBZ/tYJDHjd7S5Jm6J9ZDhH573Sg3/Bjc1+9QU3efNinc+a+rgelKGLBjT53gU6TEVr3us9r7b1umD0jeGEUMBrpW+IsXh8Ts8THeT17rtO3TAkkNlmPNFKeLDIcWMUv2zb3lOwDjqsvdmdv50oDHse7fn57y71y8nIZRH0uIsKEcEBAvAyE2y8zx3EhkJO4pOH4A7sNrSO5S0qCS607iCmfx0sNoaYNK2YKnA441a3iKCRlVSQyk3+D/dSKbN3Ng27rrqOkImTtPJkehorSvFAQBHL84ToaeEzvgmfpPslb0+79CwF/uVa0ydy0FKgJVHasWqM6AcE2s4zWTu1wiXW2R7Kq9t1GUbuDCUUcZDOprOqJDQJBdMVSTUADUCzFFxmjYvxQZ78Tc6ucZl2zZXg0/e2zQ8H+itUODqvSFf/GzDrYppl4fnzZDy4ZYoZjhYpOED7i9fYa1EyF6SV1Rb5sy9UTVHOfUO8KjYO4AIjS8dqIivAbx4BZoTDrMPvpHqB6cCIVvkoIyitPY7k66zlgk42b54TL3MEHw1OqMe+sgbsRe6wjEqjyz5spEo2RFfb+C6ohsbH37n0zS+thlJPZ6YKDeoB9LU8ycpXuzqgvKewSFYTRAAF1biseartw5vgPC8FNRVUFaDkKuj6DP91C8IdTh8LHRyQaFE+LhjxrdSRKXNiAFLzZnpQXptb0wG6+JM/j8RWJqQ29BV3yNI5dn8GrtKFw2HWJgQwFWERXI8ZasTlUq9pb8vYVlIDbYBeGJy3cC7y4foiqWBoc8iY4I1YZABLWOcwh7SEo5TcUC/Q4s2tc/WnoKAmiec9OMhZv5aEVHxKys/UHTd9WM//gmQ1tyJa7eib7Ygnu7x0/ppYsGGo7XRdgnta8bcK9Sw4gGuBR9kA3np2FIOJZ2KTy4oIAhx2RCU9NNxwZawyhK0rKCmz7hp0DrP8v0zZRqsaItkdtS9HhMoIOI63G2Ez6wuunQSyaApoLUfboPmfPjCbA41fO3C+Zc7xBX7eSN9uyCWmVg8UQ8XsEWQA6cBqYbtggoQqGuME/sR335341OflCJ9ctwPMnX9P0a3gNyrJYlH7qAyEXAtMf/M5MDhy3fTHu+CmflG5zoPxcbFEgN1nnlS/KXFrruhDFaMUciBAlz5J+yv0g1dKH+xef00TdZBpsy6l8MamhaGRQqaLbCNXfn/eQ9cwjoB6J+CikoJWXx10850BpLZA/bP2ZqCWJHqylI5gUldDWmt/OZ7eZu4bfWEOchtiKXbtSpxtdACz0OyGKYHKKSuGRcgyhf5YWXjpRfTdOhYctDsfSGNlpy5v3kF4EMmYKn2gj+v86Gzlo/2aOCuRHAacdZtc45jyPTrb2O3Rp2uD1aahR1wHZdbwLQwdtjqHzMGHGLrUujlz0ZDLnX2rmRASPuCHzHxrvGbT90F3KBTBLyR8gR843J37mzubh3khQckGMgrDUceehA/WUSYJLlU+5nxErqoaOfAT7xSkrJvPwnNyasAY9/NB2z7eeRehK6joGkE2FT2mYL2qRNNsM0vLDiDY638WNAeqyx+rCOIwAhxEJXbMKkrugy1o4bHuzqf5zWNfqZrLp/Hn8QiMvKHOKsXu+UvClc0vi8bMV22nc3e+zS2RdpMtlRKQ/7ZHlE/Uqhdv1Q8VrtVobT1dkU9AKk1ZtRlwzoRS98ht1x6AbLXpzAUz8SrJhJuXHDfXuWW2/jt6LUdasjChWmaNRan304vnkaYv583V6FLtKdHlv+hM1g67e1TQOMPRjcKx7b9np7xkXNy7VhTxVk5EyqsAr2WweXhoz3Lvnxl4uklytrxHz0cQnpdFhPsXG/R+2l0u2Zsc3OeU9XQWhAUrijuZ2rOuBn5/2NpuoSLnGfwOFgrPtar0KwhWFj8OkJYlOuC9wQ2QF++rye93AT0sWVPzAjhNgwod8/UvRE5nAd0D9Lyy0Nd203RNCUT52Y9k46u5L7eN4W0oyWSToTL720ekE6XjYcy5TWhtAyiI4K7eLLuFiePH82jtBYHpFzWviwsH6DNHKAhjKSG/+T4kkEXJxg3BRKUQCKYlfXicE+orgXKTfMwnfyGIq9uFbp+suilVI4meW18+VxzCvouYbvzM8pcyOoicKYUqVRFQ78XUfjiAmiZ+JVX7h9Q/xQGbw2nR6wFrGiucv97rugUxyDay+SBuq1+9zIngjnd4s2HZGtAJEXrwKkPQoATTFnSQ96r/BArtwuS9Y20UMIzOo6yFdhmJ3sydJiHUOIbj3ry/md888/ZPc22iZcRfEFQfg4jjRbgJYaGzhyzN72yb6zTefy7x4Omy1N1PawMfqwPfKidmQvhTS1RxtHuwf7qdhOxVbHw2zsx9DZ5PziP4eY5rGMC69KRUSIwdY35+uQv47Tibp7M91aBFa32B1K4nEl6vQXbEojvErW/87nm8SEVNXexenem/HwY+tWuuy3q8e53f8vTgMbvxOpHtddD8gsm/QJszTDt78qoNVi+fbJ5/ET9eVSaK33OFB8+IgZTjDEwEWVTVc8NwseuWiqOu4DJ7trtKpM2dlevXqLdPkJ/32tMa6UkD+YbsSahmuuP8G0FOFKVYSd67jdQfAEY91C9Tv/MuNcggHCr5gy+/aZCM6PGGx8tWUaZWjbUIwzYCGv2aUsL25eGpMYfmyhaqkYy5QRNxLvGjQdJdu5br5m6mV+wr2XLHRvCvZWvc+IvX9Ixgr4buOy5SPXlOWN0Csq4/VWjcWoABPVfsU+rnebOVsNKnp6tdLFCnKWeqRmTFmttw1A5GGaUk1oQrDILaoJC2Vk8qwXVIZbrq9ZUSjC3B2FyydUvmuKfQVfSX+9c4M4REZQd/4c1XSUPewlva518vNsDUd0WAt+er42edNmNxoTi4HFJq4tiCesE8hJHL6Tj8ac3uu06YADo+UUk8/UoJ/RsrM6CB1kl1VRqLNXphWK+zG22HskG4wqCKf551y2et1us5H5PYjca3xgYGurCS+66hGEqN4zePHxA3wbvSI2forRxrLFCJPSSAj7hOYHpAgbR2gCyoEUbSYiI6cp6knuL9INoTtW9j5l9RiEe5o5HaT47FecHBswS62N+oPJWd0JGpmKBiAOhmdN3kXtzi4OIgMGsDpnYbrVLzE/NuNriaydYTiv+6AigH6SQeli8M5cKnFKxqzaOIs/UP18hAlzAs7b+ctDB1TuQLusRid3K84w7RCh7AWV2aD94cuYK4PJ/GfzhlGBkGRnJr29tMjrqdAEj7Dt9Jr8ut6p5zOmbFJVwpLJ/XfpsgPohqC9zcbx+ZxpYMqRTjsz//+9SzMqrbiXNj0uhgHnSSxlEqR/bIzYsK12lovSh6x1APbhWHHjIW5qwxE58V9yibfvogNgYNW390P4meuGpPW8GJVAeyCExlDkUI45y4DG9pN+qzYioFoQ8iVBaxMvzQZzm6Ddqi55bbPWvwuS1qiIAdFmP3qjKtMiNg8kQCUqUiyf05CRt5glssABY7qa+NpFSDs4nrtLolYz0mHlSA4uK8Thf+x0thfZjovMWiHH8GW3EfRmw0uOJk/mEB2Jn/793nneiVncbwJZNJkpLf0Z/9YRsl6+J8fsxzSiRpx+UEgBTqEiYIt8Dv7kp+rh1qFAAdnZYnjab4D9RA9KcI5Juh95S4Y/anB8gIQvszc/xEW+MN0Cxhm3AzLKoSjk2b5fvWwwHUA0OEuvzEKA8HacI15kvRdDN7n/XneeTfB6sTLcK2+DbI9AxX12qPdCpxLBeG8PeDOAIKrdA1v4ekxYfLzYHg1j+ppCKV7TO5u+Yj2sPqst6utEiOt11xwiUzBnJqN8aIlCb/TfpF5BHyDkVqlOei3fbvtXF2NQTl1k9IMaK45Ck65EZYXFNlgpaafkxhsbguYGf1XzRuDj3wktICDdWyjKRo9UO0KsPtGrPI+oO7gAfJ7uzfkvXHa8DEZ7JcKcqM69y4qKj0SuiY4XH8Q+DsXW1rcMuQOFebkHhby/1Qo70XU5L7F+//mlxhLCG6puDSfLAHmrIXrjRvd/IUArmDaKujAn6GmcCL4h0UbYDSKgMTteQoKlH0WaAB0dm9pPUvAp7B1a/fb/koVHPQgLR6ym722UAjaxnZBToyGSKoqtBbcvS+efrVkABOSoJi93DqKdt5PVbY63HgAtjvsL55DEgFze4oQDIthhiqPiA4LI5SP6g20jwgws2SwpOsWU67h4b0J07iNwvnAvYldVWiu9HOC9ERbtNs0Qv6Q02Poiy7i3trlIeMyNiBiSwH+RROAAzXsHzvJVAaZT7nQvi+ke1viVb+SwrMBQ/eE9k4AkosrDREwNqFYkcGcv9gn+B08/Rkd0pInOXirtFQ6945Ds/cTh+72Zv3Lpig48i4mAMjNTis4h3tfSInNob1ODsAkCMXg6JLiVecRbzIfUXwwMknD1W3cZnhOib1GWSfHDSWRUMN3SOUSaoCrz9GVLuDooDQIwAalRpO+3fzTW1fhXinE1xldaH71MCv6drUw1eF5WLVpUpDnLS7TNupKNu3a3DiEQa1N4mtvTwB7NpxpvlCSyK7AEudra9UTt1EXhcI5EJE4Kg+Fa9SRTB9fCbhDws8sNujM2BwW3LG2ML7aAuu3C5X0z6p3Y/FZMbNrcYTuhOEIg3bxX47ZWyNLQoI75CuHRoMhDUtMrCoWXWdUDTg43zywBcSJWEjm22n+nExwhPmm5pZU5zT4CygT/yTfxFX87KMKAMZFzx+REjignqu9LjOCndwXExHKwq5GbhpAxgz7ltyQE7Gd/D9DOoY8HhwnoIfWObzwQyFjOE82D7GTFq5IUUR/CRLs6c+1/6LsjUP2BWJk5mZ0d0rmG2XfUS4/mzyWeynHvzfIMZmkLbpcpad0ZrIfGcNgtpo8oP40HpQ3MYcLleHPvU/1Da4Zuafg9VraDLTuhMEOiFYefLqfYRaiGCLtTUYCgb4ZDuW3+B69EKGt//sRsr1jdCbpop558EcFf9GgznT93CxdrnyC/PgEHppttr3rSdTA/ivS250jLmeJCUBb4ky0tLVtBU9pxKSjqDCvAD2JO7uQnnBgWSOPYrPB+wkma5pAr7TjiwTiDStOfGVA5HrlyBMgTC3NcucxUFRIB6X88IicGYwe2FtI7rp3y0qketsjOu1MV2CnQK71e4+28y+1SdF4c//CHEbb2LPfHjVsaf0/wg63PP+ZDsbFlpsay3nsuaNIFx2sCdS2EJ+ywND+cS+9msz2aLMZmxXkdWTY1S2EsiiXCIy6/ti9ul49RVXshFsL42N27aX+segNE/SuTWIV3JHzBWoHinECfYzCTIts5H/hWSLz3CGjj/xmxwh0qKh6K0ak/+O3nRSr7IQSZLF0rXo303QYJsbsKYGAXSXNVlyKNu4qiIfXmHiP+gEd+x93sebIcz5mPnxTFiCcZZup3va607JJXi717xCDKVw9TF9BQUjCuR7kWYmiplXmHDo2A6t7dhbW09T1jykI+8u1OYDBjpfPAygtJgYTQG4p2laRoZcS4glgjhoq6SsnhMgNTZY/aUNIpsycCCwWy7dg0Df1WT+vMBwfZg+C6usISFDeNptb9E8Ob+qi/HJRmwNKbnqLf/dgKN70+r/As7ljZCH3gSoeh9xeLdhW6Fs/Bc4Jo1Trth4WoM2yDtqddXMiOVn3GaacurjXnJtrapsp5GrUplNCor10Xk1aAZyMIDZk9C75YhpS0tKoXpLCgfPHGhL7z8lWt2uQx8G4ZmPO5lI9zX5UUUVdg63gJeTKrZ4x3YLmhiUqI+cwVWFi43imXHaIKoOcrftGR2IEHBbhc1sibz3m59xMlvrRaIV3PSek4+yT9Jnmsb4q+XQ+ByDgwCYVd9cXKATKPiEqM4Ry4fvhvqUcYMlhNhTyCnhyv8desEgDt3a3E3NxENgzgcRYM10LpNijMyTXQv08kOZBaSAeR8lI/jq89KSe0M4ZfLmY7Lt0//WT9tZsfYMYbkYgxL5DXrd6P/SXHlZFhsqzRisnCdLucjTU6Q6jF6qNovRC6e7a+rItud2GHc8cctOzhrdg3m9JcYcz9bFVTDlHGyEtioyj+gps0ecbZSRGIOjQpjL9G5aM7YSLnYp+4skJPtjEErXPkcU9nd/+qMQg4+Jvstm+Gk+VdipCJ4d8vcXq6Sp47pqZ8XS5eYv8PSl2IFSuVM74NVCJFNgD3SxV5dYGP4ZguiRo14MIWoghnwkCj1Hjw9TRLco4zxv6sObXxctsyu/Mn7XoJwndx9w/fO33S6WrKg+gsmoFc/QEOu+SmARmL1u+/AEn6HIbsYREM6MXCt+CxW8jTZ06XJ/Hmsxa9+uq3LAKqDZf1zIPSCrg0rZWnvf0EDGNcTo1EJjF0PdWYf+BP/fWRMG9SvJr5yTRn1ZZwEPaLOfMDGjf7DMxmcRXz2lbVCKwsrfHB1sicFjEhuhLuBPZYsUdvax6BcVswy0zV6oe/gHYQdY7AqLKd+AEsyxBa+N/+v52RjAf4xuM+NpYG3JiuBF2XKOaZhHJXv0LBmo4WkXCmRqG2VQ+LSvKxVvtJrZKACQn5DHOb4FPiN/YTyq9lQENkYkPnpCa0R2OM8OnoOWbdOmYOD6xYuhQZ0u80ZUBYGYM5LXDfPkSWWxo8Pm/qBNA2JQPCkUwu09Nxvd+Y6G8iyT1NJLU0EZ/juzK1e78mVy4R1QphWxYf6tc6LsjPLLLbBSyF2QQyPt4wx7ZpcsL1u8oID9P1XLjYoitPd+rOzoZfVd2oN5lX+yUE9RxdtVBBsQKwUUyJGj07T49a9nJWh3jO5wvrM7UUvHn0CwokO5cF1YCnXmafeCMj+uBv7ob2tvpdVcKBBZT8jEqLwYOq13zwNNWI8f90/SlO80sPVqbM3H+kln5gdCfQcvJQMAQoQ41BBplHh4BDu/DrT14//MQwS/MIIm3YxFQTTVOwl7uZ683mILdmiVEuQnPytsZFw1W45l/h1uZIl5vv6btX6ml9EJY+1IZ6aKeLkuj31LvpeEHYYdPGmC34ZIPI4OCBKMz5p7dQ0Xi1UFNDr7hQv/50wKakWQyfhtyMesapVoJBTfQed2jUI2WtFY6jCFldGgk3jh80pBLO9e+NmT7M97zdmidHHUNyiTJopUg1/M11EIQRtsYJ/55H3rJXk0TOIobpwL0h/+/nSMFJW0xi8CDup9eFi/2xAT7iSX7HzwitDjYH/coR0WGcCrlZRpodAIO/XktfvWZrS7T6zpg0ZEfA2BXSmOmsY/wHiIyPTop2lOcyXFW4T5lvVvQRRGjX8xahgMiSdNycM3xIn9+H7TCCOWmzMvc9WrkwYVthugA/2fq9dBfPrLiQCQ5spoE6CAscP+6uRJPVCwKAohCkvpfi2SBqjDZCr2vBNZOcnc1BOvX+PCyCfuw7LWSPVHdrj+mSSx1FTc+TeJ89ubE5eYBNJFvMDWCAsqY+ICZB7GgzQksqslfuWzKa6Bb3GjoHFuu1nc4H/COBPwdxQJRrSoAfYXay1jcJkUYfTRAul+rGSg3Sovv9ldxtwwrPuWrOzBOhwwxbtgPebJuc+NSeyQ3dmabCIkPf4Rl/AhaeFuvOpBm22Aj24pqi1T6BZ5i+STh/Ex+aTo/dIGfI9AgkGJQtazFw6RrBNUpNZ7wbzR4o6fsHfRJyKLA857SHQ8FzD0NDa1OljQ7eCTDtU8cGjP8uZwdg4NYOhcPx2KsTUGLvXNlX6NOdWBYb2Z9/i+RHeQKWsxn1+Uy2GcpS91uBJkaBAb4Z4j8tH56UlejAxyZ3//ZNzMRtbWfWn367hM0z6dMnyCDrL6KQ5Zxu7OEJoDPAxwMtDMVnIZZLFFXkxMxUAqorkaUHuh+Y1OL0UgjSuCaXgtUnk6w1ZU9EynQDqOTn/HyRVZcqQZfEaF+ADqUJ8FRvqU2Y4Hnu3O3wGkbXUb1R4qZOe0pPEyvLkiKq2Qic0bSsOoAfiU8wHQmDnvI4VBqUcN92aVvddPzI7vYEk+EzVonLbhi4fVTu9VL8kTiZWIdH9sm2yIgbd1P4K2+kZEgjRdY1JBci7xiqcbkLxh+S+YgcqJ9hykb037MivpqighdR5RHc3dQQ9ajIxEgd2uwQJMDwu2GDMnJq+qyojfCuTAJml751/fvEvpLOLtf1gi0aOdJFDOqV1xCSh8ayZW2md6bAbSB5x2OMfmJ8e/EaFm5x0BmspWsnp5uTKw/fieOkQt0LWTVyoX8g/x3j8SzMyX0u+4onHY51bHtZIn/dBBRmdBm2lPJMCs8B9qAHFzzmX/i7RP2Xdg0waVeBvzBEeel8nAboVjSQNEpAUg9H/Njt8O65CF8cp13t+6Ijq6qbcE/cMRKMSLkCpqyWJLlRUpGi14LCtV68gaiWEHnLyqGfn448ldJlPu0Vqcaedggd4tIN8oAXS7DFGHCsh50Zildm0YO4nVY6D7vc8HeO9/WuHEMtlBox1HjrEmqYN7fCznQYW1GrtEhSoNhvDqJeg1luhBomjaIr5+YgEdlRNFqTw06379Q9cLy4bk6Ow3RmYYTVSgzErSoLE/txkgWqqlUBw9/0iqtLmQ8qZKgmISS0YPePqE4i/WeaDSPDEbjbhc1APRS0xw+izKAAbP9D4nbjiqzo6TUi9WgeDjGANXxzaP5kWs6lY79MR1dzGEbj84w8ZLJXjemFwiUu1KFnuRFK+f2z0N8UF8BrPHqVp2o50r5uzo9QlwRs++YSDEvIUXtXcLYeujZwukMfQmhLZpG85uhBA8Dc1jvCP6VEwCoyHm/Vqiha+oetv9HRpt0RN1SOcEFQJcBpInW0vxv8j1SpA25Tbfz2OPwr3OutNaAig8jur3jV4jEK9Gm7jgzXSJk7HNZXDRUFtMEjukxZNIwYntQMgYdquuepcDKHNTDbe8sA/5QTvqgr/8DG6R629U/G2jB+HAUb57R6a7IbzhxIdsk2AEI2ESHSUy8ow5tR030ZaEzvbDaZAihiHJ9lSlL56xm+8W+VN4vl0pLuz0chCU2YMnKXynqzIelw8fg/fUz3dcuxNxw0oIJ+qvxdFhzwQWlclzjYMdd8z/pySnQAVfG0RdgpozVkg/zjnB7uVsi8L1ro50RSxjous0P3ncUv12nfnvAT9NwiCOpDqYvpa00pVsqJ4pJRosaIQsvXlOgJA086ykfchtPGMhETh1hTazyJhdwWGDL3P4W8tulIuKPE/r0aTEGtkpjrVnauKza2UUCWk58lYVrRJWcTmhw+UpwHu6e/3L+DuFx1bfNDfaZvP5W09ravU7q8pgXt3j98zrsLTe6KjxOU7VXE1MdMxE/xLxGUFmKE0jphnJSAMv5cJtC1VVh1Qdp9Hwp2n6iaZrer0AlAi+jV9gWSTqqEnzBCVaTJL8YStyGaDJxsL0N5gtjPLn3eU1vsE/GM04TPnN15wCzpIBJXi8DMblNnX92oCGsmdSGjFTbWKAygeYfcWYo1kvNAItd7XLlzu+waWBdItA5nBYHnKk08eGos8Dg+YIpJ7WWpbWslNgtcJy/Zw9bltTcc8j5RGh9xzRZKn8U/mwcFH6kLaMjxRFu6ki15qmJBPNedseewUqQIpiBBfGoOJ8WCew+0/8JQ6xc7OqXyzMsMsOkw+th5cmmGUvaXpDz8qMzKtgnMIuENKdhQnUUUogob1xCW8yx3beEYtz8A88J3Wkv+yBGgaByjrhdsTQGkFyFcFDzq7Jo4nAO/czJNAt8vCrqWxXZxSbo+LuNmrnfRjZwHEpPMw7sHGnmsLtzws/6worvMsUHxNCYyMh6cJXNJrUDjx4eBfkCj3OHJuLceAuIH2Bq5ihGTrExkprO6T5uWLu2dEbv2OsCzpzCP2YMBnpiiJkFar58DUKAheD4DarUL4uii8mCeORgMDZeZqix7J/LXqpaVb1VHgs0dg434p3/LQwrvqnQMFFl96vh13Ev2mkSQBSbpcCBM1J+EYhK1ZUFztqtyrGQY1SI7+CSa/QWHvUz5sOlqDhURLm8xRYLi7QFcUB46eaFgvlvwLE7OM+Ie+TnN0v8Zait0JYa0x+9lbAmeV5cOnKcrHJPDMskEKW5YF2ipuVk+pWymdcUw6e6WDxuAgb1vbcSYCx+IdqQw39WZErF5JFv4FbOQwI4p4AUaLP/kl3E5MgTVcK0T190rzHt4hY7ZQ6hUnQ8BB8knB5Tm/Cr/wBUpiISlm2wMgFxQnWKXat30TllWfLCVdkn3GDFJXX0lAdzOw/e5Pef7JhdxW38G/67b7vRcz3fVERcf+Xp9q7cuUIvN7u4lpW3GsS8kE4pg5LOEd9ZEW4rlq6AvWFIKALJ5DG3k8EK159cj02s1TJtu2OiSbokqH4YCqCOtUJNGw0jC7Xu+4GGGZwOUDptRy7XH5cN9TyQQXKFTiDAap10exiRzZv5T1kNZkrlfouJLFMp0g/WOzFOHb7lr5ZMq5+WRPKWi2NqJ3QSBjzQkPYbqtqeUanXgOzdv9DSTN0DykI7ChTAipv0Lj+YcavQq07cTxbtkVHo6sORUcf2kgWeXrcYiok+1Fz9+oZiNffBY5oJgDbL+ob/YPsq1BDiAXPTen9iOEJ/7qIzBVckUKHolV62LHYMUiiNK26+jQiH8mQhZ2jgn0jEK9wFWZ4hwZNqa+MsbyKt+kkjsTDwoRmnkz7eHLUdPuTXQQiR+pMASZz6OowHUG5sAp26tkvKynD1QgTyLfDGebwprxpxPr61RvZnVhDmLf4je1rTJUuFWlydCm5J/mT7YMl86k4XJiZ71mI5U64h5vPeeN+ZkqGYWURTc630oddWWh5fgWjtLDVE4VpWVCOz2adpv7SwYDHDRmDW+/K7I1WXjQKqNPPiCv6aXjEo6kP9qXfol+5SZISpgsLAoePyB2nyrj4qfecmkcdeH2S4bDUDk5baxjqTz2jnQHsTPZgH6nDmXN286xjcMhLw96KZheaLDfU1KXGzduHDd3ksFgTJ0ta0c/tYsLbSjIEJs3JIAW50Qs5UIZKBbbEaaFOUyvv+naZNXHob1HxDyOa5NNVOnqf34/otd3vVqRmm5flt9RSEz37TaWPqEVpJf/nRgelG+3MIXOaM/c5/jKokwGkVAhEFtXw1JJcAoICVWSfBLoLMInTN0hlFYqxm+RWmcokV8u0+OrGYqZVbtTT2Hym0U07D94BMfT5f6jbeLSX3lavnHpGg9VDc8PigDZ0ipNkoXkXkwzX+O21O6JYoc3CHpYkfZBAn30ObaN5IYH3G9hCgmuAIJQXswGxUMLWRK+gBljuvF2V76IlnHD8vG9gNDFQWDxQRD5HgL0IYghOpcYcFO4pqFgXvE1SDuOiriKiYKqOk9SRPItB1hdV5SOU/9snU4pymEEZ+ev9U3AJbSJsDQeyIaP+02P7Em8Lcqfyq9bu00reNagYMxXcJc++vibcWVz6kAi2Ppi8VjepZ6iiWoeQOJzUIsrLHIoo8qqT58HFfm3+HFFhjcDCdfxinVyYIEU8oJnwDClPX5/fR/jKGF2XMOqIvwPzalAErOasLBNYpOl7buvyxIEYJw9Jhueq/4KsjO9EgAMinRRB1AYAgHDCYGpxEbBUjnTbMETHwxViHqKYovuoQG9pSxCiEI3w1j4x+SU9bzjpDN5Q7RCFcgfRui57qZn7ArVoR7zJcf2SPP+8N4uqNN+XwTLEEISoWcWvQQduzp4dXpmPomKBJYvAirtL4T573UG9RNb8Lrpgfb5y34MYMXXYe5REahqby87vv0sE77iAUnf6PXru6LNzETbV8FrXQUOOEeva8LscpywfJpjvqitzYpZQ+MpWW5gdap3J5xL6upECo78WQtZDYoyBD+spCDkG6noOvXPHlLpdTLRZ+Jp3w6a2caHb/zf5PbvGXDqx2XCW9z2c1FMXW+0TM7LklmuCNSoztEmqRlDnro0E4G1Hw3y7PkQNEHAraMwikCIO04tZmjehqkc8RHUfYs4YV3u7vT8TIIezTIUCRFMeYNqBQXGReXpOReH7LiStkmz63d60WEzuZmn/xuj6rTQHEBU/pDzmDz78dUoscUAF5kZK3D9jOV35rkaegY/wEtltzgCaMBTKA4kGa/WpKac68R86xeLNtYZDymWRdVKCdJ/5mlTlcBUHxNQPAxUoE7ub0BFY9KoZvw7b32dgiFMK/EBYfPQrjl/kpn6/Hdkgd62CYXqZ9dn9IynP2nDAJ/UWT76+DRCknQtDDSMz0KeoIHjo0JKd0cTpchry+5n4+ezkA5zi00wtlVW2gcnp8UAf7BHpYe2qLb1qJIQZRUQFonhcD17kB0qIOq4oB5TQAfpexMoQrx2ei6iuxBXaIXOdcTA4Jbolcw9L5L/nv1loZ5bq7KEE2/YA6jiXQ9XpuGMHJAejydq9uOtDDGjJf9JnEEK1EwMMxGSzeduzhVXZvOy+bj6cvrKn0X3m1ducSp72pinlcILZok666vyiMrFoJIdWdOiafMipfLrisgFLCUS8nu1j2mxxkmamjyl18Jc1HqHVzOwlXM6Lc7aFHUPNV7K7+aM2yIXlyuduRmdQWijcEC8lNr5ovVJbc25XRDy5zRHIaPRWGNkjvQ4XHwbcVa9CSFPY54ZZe6ZCPTyQGLjJVAhXZLYYcDlZwhNPEmmZ8Fd+GoRsARfV/3QpZ9AIMPIpJsn/t07mJsIaN+kGhtQSG+zUf/ivt6aSUUim8532mwABj9gRjilfTmRa/Hc3k0WH9DOddQLg2y58OcypUb0FFJSjdETSGSCmsAQkpiHX9o3XWyuBD1qW/zOL3zEXDZm81Iyr1U2irRDlgJBJLEvM9p/roDuf55+X2TmJQF0zzujSI5UmmpbfsgL4cQez1s6p0sOY97GCa+yuTb1ombsNeuF+6H67hUk90mWJr/5mG6USs+TVE31q9ZZX3YPkJxwbLZ+KTVp6yWZSj7BkBVCC7FqMgBINZ5nsV0eKvYtRbFkJ6/lr/EcprmBCdtcMZCWRq/mNEcjZ1H7Bop8I5354A2kCrsWaa9D26j+OIiUMjj33T4bOh4kEP9akLBEgOVcVn/EB9NoYOPRW+u5cJqpfZCT5e3bJSmQ/Hrz1SZKQOvWyeKTY64Jlhmy3EBeyK/Yc1TmSZXj58TLZ1dojQQFK/fp+Y+PBGY07lC53F4tv8xqIKIJVGn+4k1ULkkAaRy3qQsChptCUCTIrJxZl1QsY6+4WIQlsWG7/6CGsas3Q2VJAffksy5f0cElbkhPDebYVH2J1RJ1QrAeOlWzIfu+EkmLIS0O53wMF+l0saNwBxPat4QLtLgi42gdohC3UlbhwBha6K0Qw4tqcyroA6CZVUj/EUpe0qKyqT5Fsd7+fYFKN1XoBkbwuPX8T4JGUTRff4sgx37vajTd81eJxwGZdxE3wQhcav6mFVQt04Uk1lxAEU901g9e6qGWkm8pWq32TCELbF+/45TQ2uOkAsTA+brLmDToGxc9wb3Pyhe9XTwo9a9S+p3pA4EuCVUmoom5CP/LgCq5I4OehTwIeuFLN5W8LjqyCYuQThbVUXcy/Fyc2xrENdyhz9zDm3IncaLgR7XJLAgFozSlD5q6sQsyqzbzq+NiVJxNrT3sAcGQ8T0vBuClYfNBChUGZ2WzQbtyz7d+BQRHkMVJEre10GnDCgPHIcyQXGF/z2AgPsY9UbRvHauXZ2PwQn+cPVVavHTy1Z64abpmlSJSF1LU142uerU2HD/CqgXUacp8li7qipCeZKIQs257j45oXyKuuOTQC/njrxpwg4dLwdJ/Uq3/MnnAscZjFxOO1IMLFr5kIHIlD17UVz5G/2Pe99PXhPASgD4tHB+NtA4jPoZHFWT42OJZiG4rb/Ga2/F1kcOvUDusg4sHN19CeiHdWmDmT8Thut37hbLL1YN7OGhO0m1pf0gzP7cCakkfKbPuZ6WLj+C/pqlWKBtUBTE2a2E9y2KMeKIhFSzCiGgByJMqTLmntSTrxBpqzN3tOln8w=='),c=>c.charCodeAt(0));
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
  'Dua tas dan isinya sudah tetap. Kamu bisa mengganti nama dan pesan kecil di tiap hadiah.',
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
  data.gifts??=structuredClone(kit.config.gifts);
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
  field(gifts,'Sebelum tas dibuka',data.gifts,'hint',2,90);
  field(gifts,'Setelah semua hadiah dibuka',data.gifts,'done',2,110);
  for(const [title,from,to] of [['Tas kecil · 2 baju',0,2],['Kotak merah muda · 16 hadiah',2,18]]){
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
    (draft.gifts===undefined||strings(draft.gifts,['title','hint','done'])&&Array.isArray(draft.gifts.items)&&draft.gifts.items.length===kit.config.gifts.items.length&&
      draft.gifts.items.every((item,i)=>strings(item,['name','note'])&&item.id===kit.config.gifts.items[i].id)) &&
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
if(assets&&!handoff?.review&&new URLSearchParams(location.search).get('preview')==='rooftop'){
  requestAnimationFrame(()=>{
    showView();
    startFromRoof();
  });
}


message.remove();q('workspace').hidden=false;performance.mark('editor-ready');
})().catch(window.openingError);
