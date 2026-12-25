import cytoscape from './vendor/cytoscape-3.30.4.esm.min.js';
// dagre (layered graph layout) is loaded by index.html as a classic script and sets window.dagre.
const $=s=>document.querySelector(s);
const el=(tag,cls,text)=>{const n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n;};
let workflows=[],presets=[],assets=[],selected=null,metadata=null,favorites=false,offset=0,total=0,lastSignature='',busy=false;
let sourceAsset=null,endAsset=null,toolCapabilities={};
// A video workflow's reference images, in prompt order: the first is <Picture 1>. A null is a line still waiting for its image.
let referenceAssets=[];
// Extra networks added to the checkpoint, each {kind: 'lora' or 'hypernetwork', name, weight, enabled}. LoRAs come first, then hypernetworks.
let networkStack=[];
let activeJobs=[],latestId='',latestAsset=null;
// The take playing alone in the Branches panel, whose frames the arrow keys step through while it is showing.
let frameClip=null;
// The clip whose connection the spark rides (see moveSpark), and a press on the spark while it is held or dragged.
let sparkClip=null,sparkDrag=null,sparkPressed=false;
// How many results nobody has viewed yet: all of them (Gallery) and the clips between two images (Branches).
let unseen={total:0,clips:0};
// Sound for every player: muted at first, then however the last player was set, kept between visits.
const sound={muted:true,volume:1};
try{
  const kept=JSON.parse(localStorage.getItem('pixanvil.sound')||'null');
  if(typeof kept?.muted==='boolean')sound.muted=kept.muted;
  if(Number.isFinite(kept?.volume)&&kept.volume>=0&&kept.volume<=1)sound.volume=kept.volume;
}catch{}
function withSound(video){video.muted=sound.muted;video.volume=sound.volume;return video;}
// volumechange and play do not bubble, so these listen on the way down.
document.addEventListener('volumechange',e=>{
  if(!(e.target instanceof HTMLVideoElement))return;
  sound.muted=e.target.muted;sound.volume=e.target.volume;
  try{localStorage.setItem('pixanvil.sound',JSON.stringify(sound));}catch{}
},true);
document.addEventListener('play',e=>{if(e.target instanceof HTMLVideoElement)withSound(e.target);},true);
// The queued job the Generate form is editing, if any; the user's own draft waits in stashedDraft meanwhile.
let editingJob=null,editLocked=false,stashedDraft=null;
const profiles=['fast','balanced','quality','maximum'];
const titles={gallery:'Your image collection',live:'Watch it take shape',generate:'Give an idea its shape',branches:'Shots that keep going',history:'Every step, remembered',settings:'Make yourself at home'};
async function api(path,method='GET',body){const options={method,headers:{'X-PixAnvil':'local'}};if(body instanceof FormData)options.body=body;else if(body!==undefined){options.headers['Content-Type']='application/json';options.body=JSON.stringify(body);}const r=await fetch('/api'+path,options);const data=await r.json();if(!r.ok)throw new Error(typeof data.detail==='string'?data.detail:JSON.stringify(data.detail));return data;}
function notice(message,action=null){
  const box=$('#notice');box.hidden=!message;box.textContent=message;
  if(message&&action){const b=el('button','quiet',action.label);b.type='button';b.title=action.title||'';b.onclick=action.onClick;box.append(' ',b);}
}
function run(fn){return async(...args)=>{try{await fn(...args);}catch(e){notice(e.message);}};}
function tab(name){if(!titles[name])name='gallery';
  if(name==='live'&&latestAsset)markSeen([latestAsset]);
  // The newest clip on Activity plays only while that page is showing.
  if(name!=='live')$('#latest-preview video')?.pause();
  // Leaving Branches pauses its player but keeps what it was playing, so coming back finds the clip, its spark and
  // its frame strip where they were.
  if(name!=='branches')$('#branch-preview').querySelectorAll('video').forEach(v=>v.pause());
  document.querySelectorAll('.page').forEach(p=>p.hidden=p.id!==name);document.querySelectorAll('.nav').forEach(b=>b.classList.toggle('active',b.dataset.tab===name));$('#section-label').textContent=name.toUpperCase();$('#page-title').replaceChildren(document.createTextNode(titles[name]),el('span','orange','.'));$('#new-image').hidden=name==='generate';location.hash=name;
  if(name==='branches')run(showBranches)();}
document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>tab(b.dataset.tab));
$('#new-image').onclick=$('#first-image').onclick=()=>tab('generate');
window.addEventListener('hashchange',()=>{const name=location.hash.slice(1);if(document.getElementById(name)?.hidden!==false)tab(name);});
const imageCanvases=[{width:1024,height:1024,label:'Square · 1024 × 1024'},{width:832,height:1216,label:'Portrait · 832 × 1216'},{width:1216,height:832,label:'Landscape · 1216 × 832'},{width:768,height:768,label:'Draft · 768 × 768'},{width:512,height:512,label:'Small · 512 × 512'}];
let optionsWorkflow='';
const isVideo=a=>a.recipe.media==='video';
// A clip's length to one decimal, as Branches and the length slider show it.
const clipSeconds=r=>Math.round(r.frames/r.fps*10)/10;
// The "What to make" menu holds a mode. Each mode lists only the workflows that can run it, and the mode
// never changes unless the user changes it. The API operation is derived from the mode and the attached images.
const mode=()=>$('#operation').value;
function videoMode(){return mode()==='video';}
const chosenWorkflow=()=>workflows.find(w=>w.id===$('#workflow').value);
// A reference workflow follows a video when one is attached (vid2vid), and otherwise builds the clip from its reference images (ref2vid).
function apiOperation(){
  const m=mode();if(m==='image')return chosenWorkflow()?.reference_images&&referenceAssets.some(Boolean)?'ref2img':'txt2img';if(m!=='video')return m;
  if(chosenWorkflow()?.reference_images)return sourceAsset?'vid2vid':referenceAssets.some(Boolean)?'ref2vid':'txt2img';
  return sourceAsset||endAsset?'img2vid':'txt2img';
}
function modeOf(r){const op=r.operation||'txt2img';if(op==='img2vid'||workflows.find(w=>w.id===r.workflow)?.media==='video')return 'video';return ['txt2img','ref2img','import','frame'].includes(op)?'image':op;}
function fits(w,m){return m==='video'?w.media==='video':m==='edit'?!!w.source_image:w.media!=='video'&&!w.source_image&&!(m==='refine'&&(w.id==='flux-schnell'||w.img2img===false));}
function setMode(m,workflow){
  $('#operation').querySelector('[value=variation]').disabled=false;$('#operation').value=m;
  const list=workflows.filter(w=>fits(w,m)),current=workflow||$('#workflow').value;
  $('#workflow').replaceChildren(...list.map(w=>{const o=el('option','',w.name+(w.available?'':' — unavailable'));o.value=w.id;return o;}));
  const chosen=list.find(w=>w.id===current)||list.find(w=>w.available)||list[0];if(chosen)$('#workflow').value=chosen.id;
  if(m==='image')sourceAsset=null;if(m!=='video')endAsset=null;if(!['video','image'].includes(m))referenceAssets=[];
}
function fitRefineCanvas(asset){const scale=Math.min(1,1536/Math.max(asset.width,asset.height));setDimensions(Math.max(256,Math.round(asset.width*scale/64)*64),Math.max(256,Math.round(asset.height*scale/64)*64));}
// Video workflow packages list their own canvases and clip lengths; image workflows share one canvas list.
function setWorkflowOptions(w){
  const key=w?.canvases?w.id:'image';if(key===optionsWorkflow)return;optionsWorkflow=key;
  $('#dimensions').replaceChildren(...(w?.canvases||imageCanvases).map(c=>{const o=el('option','',c.label);o.value=`${c.width}x${c.height}`;return o;}));
  if(w?.defaults?.width)$('#dimensions').value=`${w.defaults.width}x${w.defaults.height}`;
  setLengths(w);
}
function data(){
  const operation=apiOperation(),upscale=operation==='upscale',video=videoMode();
  const [width,height]=upscale?[1024,1024]:$('#dimensions').value==='auto'?[null,null]:$('#dimensions').value.split('x').map(Number);
  return {prompt:upscale?$('#prompt').value||'Upscale source image':$('#prompt').value,negative:upscale?'':$('#negative').value,workflow:$('#workflow').value||'flux-dev',model:$('#model').value,quality:profiles[Number($('#quality').value)],seed:$('#seed').value,width,height,count:upscale?1:Number($('#count').value),steps:upscale?null:$('#steps').value?Number($('#steps').value):null,cfg:upscale?null:$('#cfg').value?Number($('#cfg').value):null,emphasis:!upscale&&$('#emphasis-text').value?[{text:$('#emphasis-text').value,weight:Number($('#emphasis-weight').value)}]:[],
    frames:video?Number($('#duration').value):null,fps:null,
    operation,source_asset_id:['txt2img','ref2vid','ref2img'].includes(operation)?null:sourceAsset?.id||null,end_asset_id:operation==='img2vid'?endAsset?.id||null:null,
    reference_asset_ids:['ref2vid','vid2vid','ref2img'].includes(operation)?referenceAssets.filter(Boolean).map(a=>a.id):[],
    loras:upscale?[]:networksOf('lora'),hypernetworks:upscale?[]:networksOf('hypernetwork'),
    variation_seed:$('#variation-seed').value,variation_strength:Number($('#variation-strength').value),denoise:Number($('#denoise').value),scale:Number($('#upscale-factor').value),upscale_model:$('#upscale-model').value,
    refinement:!upscale&&!video&&$('#refinement-enabled').checked?{workflow:$('#refinement-workflow').value,model:$('#refinement-model').value,steps:Number($('#refinement-steps').value),denoise:Number($('#refinement-denoise').value)}:null};
}
function saveDraft(){if(!editingJob)localStorage.setItem('pixanvil-draft',JSON.stringify(data()));}
function setModelOptions(workflow,model){const w=workflows.find(w=>w.id===workflow);$('#model').replaceChildren(...(w?.models||[]).map(m=>{const o=el('option','',m);o.value=m;return o;}));if(model&&w?.models.includes(model))$('#model').value=model;$('#workflow-description').textContent=w?(w.available?w.description:w.issues.join('; ')):'Connect to SPARK to discover workflows.';$('#negative-label').hidden=!w?.negative;$('#emphasis-section').hidden=!w?.emphasis;$('#negative').disabled=!w?.negative;$('#emphasis-text').disabled=!w?.emphasis;if(!w?.negative)$('#negative').value='';if(!w?.emphasis)$('#emphasis-text').value='';setWorkflowOptions(w);updateOperation();}
// Every clip length a video model accepts: its frame rule allows offset + n × step frames between min and max.
function videoLengths(w){
  const rule=w?.frames;if(!rule)return [];
  const lengths=[];
  for(let n=Math.ceil((rule.min-rule.offset)/rule.step);rule.offset+n*rule.step<=rule.max;n++)lengths.push(rule.offset+n*rule.step);
  return lengths;
}
// The length slider stops only on lengths the model accepts: its step is the frame rule's step, starting at the shortest.
// Every accepted length gets a tick, and whole multiples of 5 seconds get a label.
// Switching models keeps the length closest in time to the one chosen before; the first video model starts at its default.
function setLengths(w){
  const lengths=videoLengths(w),range=$('#duration');
  if(!lengths.length)return;
  const before=range.dataset.fps?Number(range.value)/Number(range.dataset.fps):null;
  const first=lengths[0],last=lengths.at(-1),fps=w.defaults.fps;
  range.min=first;range.max=last;range.step=w.frames.step;range.dataset.fps=fps;range.dataset.default=w.defaults.frames;
  const at=frames=>`${(frames-first)/(last-first)*100}%`;
  const ticks=lengths.map(frames=>{const tick=el('i');tick.style.left=at(frames);return tick;});
  const labels=[];
  for(let seconds=5;seconds*fps<=last;seconds+=5){
    if(seconds*fps<first)continue;
    const label=el('span','',`${seconds} s`);label.style.left=at(seconds*fps);labels.push(label);
  }
  $('#duration-ticks').replaceChildren(...ticks,...labels);
  range.value=before===null?w.defaults.frames:lengths.reduce((best,f)=>Math.abs(f/fps-before)<Math.abs(best/fps-before)?f:best);
  showLength();
}
function showLength(){
  const range=$('#duration'),frames=Number(range.value),fps=Number(range.dataset.fps||24);
  $('#duration-value').textContent=`${(frames/fps).toFixed(1)} s · ${frames} frames`;
  const fallback=Number(range.dataset.default);
  $('#duration-default').disabled=frames===fallback;
  $('#duration-default').title=`Set to this model's default length, ${(fallback/fps).toFixed(1)} s · ${fallback} frames`;
}
$('#duration').oninput=showLength;
$('#duration-default').onclick=()=>{$('#duration').value=$('#duration').dataset.default;showLength();};
// A1111 records a checkpoint by its name alone ("dreamshaper_8"); SPARK lists it with its folder and extension
// ("sd15/dreamshaper_8.safetensors"). A name that fits exactly one installed model stands for that model.
function installedModel(name){
  if(!name||workflows.some(w=>w.models.includes(name)))return name;
  const stem=m=>m.split('/').pop().replace(/\.[^.]+$/,'');
  const found=[...new Set(workflows.flatMap(w=>w.models))].filter(m=>stem(m)===name);
  return found.length===1?found[0]:name;
}
function loadRecipe(r){r={...r,model:installedModel(r.model)};let wf=r.workflow&&workflows.some(w=>w.id===r.workflow)?r.workflow:null;if(!wf&&r.model&&r.operation!=='upscale'){const match=workflows.find(w=>w.models.includes(r.model));if(match)wf=match.id;else notice('The imported model is unavailable. Select a compatible installed model before generating.');}const source=sourceAsset,end=endAsset,references=referenceAssets;setMode(modeOf({...r,workflow:wf}),wf);sourceAsset=r.operation&&!['txt2img','ref2vid','ref2img'].includes(r.operation)?source:null;endAsset=r.operation==='img2vid'?end:null;referenceAssets=['ref2vid','vid2vid','ref2img'].includes(r.operation)?references:[];loadAdapters(r);setModelOptions($('#workflow').value,r.model);$('#prompt').value=r.prompt||'';const w=workflows.find(w=>w.id===$('#workflow').value);$('#negative').value=w?.negative?(r.negative||''):'';$('#seed').value=r.seed??'-1';if(r.width&&r.height&&r.operation!=='edit')setDimensions(r.width,r.height);if(r.frames){$('#duration').value=r.frames;showLength();}$('#quality').value=Math.max(0,profiles.indexOf(r.quality||'quality'));$('#steps').value=r.operation==='upscale'?'':r.steps??'';$('#cfg').value=r.operation==='upscale'?'':r.cfg??'';$('#count').value=r.count||1;$('#emphasis-text').value=w?.emphasis?(r.emphasis?.[0]?.text||''):'';$('#emphasis-weight').value=r.emphasis?.[0]?.weight??1;
  $('#variation-seed').value=r.variation_seed??'-1';$('#variation-strength').value=r.variation_strength??.15;$('#denoise').value=r.denoise??.25;$('#upscale-factor').value=r.scale||2;if(r.upscale_model)$('#upscale-model').value=r.upscale_model;
  $('#refinement-enabled').checked=!!r.refinement;$('#refinement-workflow').value=r.refinement?.workflow||'sdxl';refinementModels(r.refinement?.model);$('#refinement-steps').value=r.refinement?.steps||20;$('#refinement-denoise').value=r.refinement?.denoise??.25;updateOperation();if(['img2vid','vid2vid'].includes(r.operation)&&r.width&&r.height)setDimensions(r.width,r.height);updateLabels();saveDraft();
}
function setDimensions(width,height){const dims=`${width}x${height}`;if(![...$('#dimensions').options].some(o=>o.value===dims)){const o=el('option','',`${width} × ${height}`);o.value=dims;$('#dimensions').append(o);}$('#dimensions').value=dims;}
function refinementModels(model){const w=workflows.find(w=>w.id===$('#refinement-workflow').value);$('#refinement-model').replaceChildren(...(w?.models||[]).map(m=>{const o=el('option','',m);o.value=m;return o;}));if(model&&w?.models.includes(model))$('#refinement-model').value=model;}
function showSlot(name,asset,show,title,empty){
  $(`#${name}-card`).hidden=!show;$(`#${name}-title`).textContent=title;$(`#${name}-preview`).hidden=!asset;$(`#clear-${name}`).hidden=!asset;
  if(asset)$(`#${name}-preview`).src=`/api/assets/${asset.id}/thumbnail`;
  $(`#${name}-description`).textContent=asset?`${asset.width} × ${asset.height} · ${asset.recipe.prompt.slice(0,110)}`:empty;
}
// Reference images are a list, one line each, numbered as the prompt names them. "Add another" opens one empty line at
// the end that waits for a file or a gallery image; the list stops growing at the workflow's limit.
// How a workflow's prompt names its nth reference image (n from 1): <Picture n> unless its package says otherwise,
// such as Qwen's <imagen> or FLUX 3 Klein's <ref_image_k>, which counts from tag_start 0.
function referenceTag(w,n){const r=w?.reference_images;return (r?.tag||'<Picture {n}>').replace('{n}',n-1+(r?.tag_start??1));}
// Seed variations and redraws re-noise the image; a model distilled to a fixed schedule cannot.
function redraws(workflowId){return workflows.find(w=>w.id===workflowId)?.img2img!==false;}
function setReference(asset){
  const max=chosenWorkflow()?.reference_images?.max||0,empty=referenceAssets.indexOf(null);
  if(empty>=0)referenceAssets[empty]=asset;
  else if(referenceAssets.length<max)referenceAssets.push(asset);
  else notice(`This workflow takes up to ${max} reference images. Remove one to add another.`);
}
function showReferences(w){
  const max=w?.reference_images?.max||0;
  $('#reference-card').hidden=!max;if(!max)return;
  if(!referenceAssets.length)referenceAssets=[null];
  $('#reference-title').textContent=sourceAsset?'REFERENCE IMAGES · OPTIONAL':'REFERENCE IMAGES';
  $('#reference-description').textContent=w.media==='video'?'The clip shows what is in these images (a character, an object, a place) without starting on them. Name each one in the prompt by its tag.':`${referenceTag(w,1)} is the image to change and the result keeps its shape; the others lend a person, a place, a pose or a style. Name each one in the prompt by its tag. Leave the list empty to make an image from the prompt alone.`;
  const button=(text,action)=>{const b=el('button','text-button',text);b.type='button';b.onclick=action;return b;};
  $('#reference-list').replaceChildren(...referenceAssets.map((asset,index)=>{
    const line=el('div','reference-line'),text=el('p');
    if(asset){const img=el('img');img.src=`/api/assets/${asset.id}/thumbnail`;img.alt=`Reference image ${index+1}`;line.append(img);text.textContent=`${asset.width} × ${asset.height} · ${asset.recipe.prompt.slice(0,80)}`;}
    else text.textContent='Waiting for an image: choose a file or a gallery image, or drop a file here.';
    line.append(el('span','tag',referenceTag(w,index+1)),text);
    if(!asset)line.append(button('Choose a file',()=>$('#reference-file').click()),button('Choose from gallery',run(()=>openPicker('reference'))));
    // The list always keeps one line, so its only empty line has nothing to remove.
    if(asset||referenceAssets.length>1)line.append(button('Remove',()=>{referenceAssets.splice(index,1);updateOperation();saveDraft();}));
    return line;
  }));
  const full=referenceAssets.length>=max,waiting=referenceAssets.includes(null);
  $('#add-reference').disabled=full||waiting;
  $('#add-reference').title=full?`This workflow takes up to ${max} reference images`:waiting?'Fill the empty line first':'Add a line for another reference image';
}
$('#add-reference').onclick=()=>{referenceAssets.push(null);updateOperation();};
// LoRAs and hypernetworks are chosen here, never in the prompt. Each workflow lists the ones installed for its model
// family (SPARK's folders decide that), so switching family drops what the new one cannot load.
const fileName=name=>name.split('/').pop();
const shortName=name=>fileName(name).replace(/\.(safetensors|ckpt|pt|pth|bin)$/i,'');
// A name saved elsewhere (an A1111 PNG says "add_detail") stands for the one installed file with that name.
function installedName(name,list){
  if(list.includes(name))return name;
  const found=list.filter(n=>shortName(n)===name);
  return found.length===1?found[0]:null;
}
const KINDS={lora:{label:'LoRA',list:'loras'},hypernetwork:{label:'Hypernetwork',list:'hypernetworks'}};
// The picker on each line offers every installed extra network: LoRAs under their folders, then hypernetworks.
// An option's value is its kind and file together, so choosing a file also sets what kind the line is.
function networkOptions(w){
  const groups=new Map();
  for(const [kind,{label,list}] of Object.entries(KINDS))for(const name of w[list]||[]){
    const folder=name.split('/').slice(kind==='lora'?1:0,-1).join(' / '),title=`${label}s${folder?' · '+folder:''}`;
    if(!groups.has(title))groups.set(title,[]);
    const o=el('option','',shortName(name));o.value=`${kind}:${name}`;groups.get(title).push(o);
  }
  return [...groups].map(([title,options])=>{const group=el('optgroup');group.label=title;group.append(...options);return group;});
}
function showAdapters(w){
  const takes=!!w?.loras;
  $('#adapter-section').hidden=!takes;
  if(!takes){networkStack=[];return;}
  // Switching to another model family drops what that family cannot load. LoRAs are applied before hypernetworks
  // whatever order they were added in, so the list shows them that way.
  networkStack=networkStack.filter(n=>(w[KINDS[n.kind].list]||[]).includes(n.name)).sort((a,b)=>(a.kind!=='lora')-(b.kind!=='lora'));
  const changed=()=>{updateOperation();saveDraft();};
  const button=(text,title,action,disabled=false)=>{const b=el('button','text-button',text);b.type='button';b.title=title;b.disabled=disabled;b.onclick=action;return b;};
  const move=(index,by)=>{networkStack.splice(index+by,0,...networkStack.splice(index,1));changed();};
  $('#network-list').replaceChildren(...networkStack.map((network,index)=>{
    const line=el('div','lora-line'+(network.enabled?'':' off')),label=KINDS[network.kind].label;
    const on=el('input');on.type='checkbox';on.checked=network.enabled;on.title=`Use this ${label}. Switched off, it stays in the list and is left out of the render`;
    on.onchange=()=>{network.enabled=on.checked;changed();};
    const pick=el('select');pick.title='The file. LoRAs and hypernetworks are listed in separate groups';pick.append(...networkOptions(w));pick.value=`${network.kind}:${network.name}`;
    pick.onchange=()=>{const at=pick.value.indexOf(':');network.kind=pick.value.slice(0,at);network.name=pick.value.slice(at+1);changed();};
    const weight=el('input');weight.type='number';weight.min=-5;weight.max=5;weight.step=.05;weight.value=network.weight;
    weight.title='How strongly it is applied: 0 has no effect, 1 is full strength';
    weight.onchange=()=>{network.weight=Number(weight.value)||0;saveDraft();};
    // Order matters only among networks of the same kind.
    line.append(on,el('span','tag',label.toUpperCase()),pick,weight,
      button('↑',`Apply this ${label} earlier`,()=>move(index,-1),networkStack[index-1]?.kind!==network.kind),
      button('↓',`Apply this ${label} later`,()=>move(index,1),networkStack[index+1]?.kind!==network.kind),
      button('Remove','Take it out of the list',()=>{networkStack.splice(index,1);changed();}));
    return line;
  }));
  const installed=w.loras.length+(w.hypernetworks||[]).length;
  $('#add-network').disabled=!installed||networkStack.length>=24;
  const folders=`loras/${w.adapters.loras}`+(w.adapters.hypernetworks?' or hypernetworks/':'');
  $('#network-note').textContent=!installed?`None are installed for this workflow. Copy files into ${folders} on SPARK and reload the page.`
    :networkStack.length?(w.adapters.hypernetworks?'LoRAs are applied first, top to bottom, then hypernetworks.':'Applied top to bottom.')+' Nothing is added to the prompt; a LoRA that has a trigger word still needs it typed there.'
    :`Installed: ${w.loras.length} LoRA${w.loras.length===1?'':'s'}`+(w.adapters.hypernetworks?`, ${w.hypernetworks.length} hypernetwork${w.hypernetworks.length===1?'':'s'}`:'')+'.';
}
// A new line starts on the first installed file that is not in the list yet; its picker changes it to any other.
$('#add-network').onclick=()=>{
  const w=chosenWorkflow(),used=new Set(networkStack.map(n=>`${n.kind}:${n.name}`));
  const all=Object.entries(KINDS).flatMap(([kind,{list}])=>(w[list]||[]).map(name=>({kind,name})));
  networkStack.push({...(all.find(n=>!used.has(`${n.kind}:${n.name}`))||all[0]),weight:1,enabled:true});updateOperation();saveDraft();
};
// Settings from a recipe or an A1111 PNG: each network is matched to an installed file, and any that is not installed is named and left out.
function loadAdapters(r){
  const w=chosenWorkflow(),missing=[];
  networkStack=[];
  for(const [kind,{list}] of Object.entries(KINDS))for(const item of r[list]||[]){
    const name=w?.[list]?installedName(item.name,w[list]):null;
    if(name)networkStack.push({kind,name,weight:item.weight??1,enabled:item.enabled!==false});else missing.push(item.name);
  }
  if(missing.length)notice(`Not installed for this workflow, so left out: ${missing.join(', ')}`);
}
// What the request and the recipe hold: the list split by kind, each in its own order.
const networksOf=kind=>networkStack.filter(n=>n.kind===kind).map(({name,weight,enabled})=>({name,weight,enabled}));
// A word in the prompt that is the name of an installed embedding is used as that embedding (the server applies the same rule).
function showEmbeddings(){
  const names=(!videoMode()&&chosenWorkflow()?.embeddings||[]).map(fileName),words=new Map(names.map(n=>[n.toLowerCase(),n])),found=[];
  $('#embedding-note').hidden=!names.length;if(!names.length)return;
  const escaped=[...words.keys()].sort((a,b)=>b.length-a.length).map(word=>word.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'));
  for(const match of `${$('#prompt').value}\n${$('#negative').value}`.matchAll(new RegExp(`(?<![\\w:/.-])(?:${escaped.join('|')})(?![\\w/-]|\\.\\w)`,'gi'))){
    const name=words.get(match[0].toLowerCase());if(!found.includes(name))found.push(name);
  }
  $('#embedding-note').textContent=found.length?`Embeddings in use: ${found.join(', ')}`:`Embeddings installed: ${names.join(', ')}. Type a name in the prompt or negative prompt to use one.`;
}
for(const id of ['prompt','negative'])$('#'+id).addEventListener('input',showEmbeddings);
// A clip that follows a video starts out as long as that video, or the closest shorter length the model accepts.
function fitLength(asset){
  const w=chosenWorkflow(),lengths=videoLengths(w);
  if(!lengths.length||!asset.recipe.frames||!asset.recipe.fps)return;
  const frames=asset.recipe.frames/asset.recipe.fps*w.defaults.fps;
  $('#duration').value=lengths.filter(f=>f<=frames).at(-1)??lengths[0];showLength();
}
function updateOperation(){
  const m=mode(),w=workflows.find(w=>w.id===$('#workflow').value),video=videoMode();
  // A video workflow that takes no start or end image drops any that were attached.
  if(video&&w){
    if(!w.start_image&&!w.control_video)sourceAsset=null;
    // A start image is a still and a video to follow is a clip: one that does not suit the workflow is dropped too.
    if(sourceAsset&&isVideo(sourceAsset)!==!!w.control_video)sourceAsset=null;
    if(!w.end_image)endAsset=null;if(!w.reference_images)referenceAssets=[];
  }
  if(m==='image'&&!w?.reference_images)referenceAssets=[];
  const op=apiOperation(),upscale=op==='upscale',variation=op==='variation';
  // A seed variation needs a generated image, so it is offered only when one is the source.
  $('#operation').querySelector('[value=variation]').disabled=!(variation||(sourceAsset&&!isVideo(sourceAsset)&&['txt2img','variation'].includes(sourceAsset.recipe.operation||'txt2img')&&redraws(sourceAsset.recipe.workflow)));
  $('#video-controls').hidden=!video;$('#refinement-section').hidden=video;
  // Animating defaults to a canvas with the source image's shape; the server picks the size.
  const auto=$('#dimensions').querySelector('[value=auto]');
  const fitted=op==='img2vid'||op==='vid2vid';
  if(fitted&&!auto){const o=el('option','',op==='vid2vid'?'Match the source video':'Match the source image');o.value='auto';$('#dimensions').prepend(o);$('#dimensions').value='auto';}else if(!fitted&&auto)auto.remove();
  $('#prompt').placeholder=op==='img2vid'?'Describe the motion and the sound: what happens after this frame…':op==='vid2vid'?'Describe how the new clip should look and sound; its motion follows the video. Name reference images by their tags: <Picture 1>…':w?.reference_images&&video?'Describe the clip, naming each reference image by its tag: <Picture 1> walks into the room…':w?.reference_images?`Describe the image, naming reference images by their tags: put the person from ${referenceTag(w,1)} in the background of ${referenceTag(w,2)}, in the pose of ${referenceTag(w,3)}…`:op==='edit'?'Describe the change: what to alter, and what must stay the same…':op==='refine'?'Describe the whole picture as it should look; the redraw keeps this image\'s layout, and denoise sets how much changes…':video?'Describe the clip you want to make, including sounds and speech…':'Describe the image you want to make…';
  const follows=video&&!!w?.control_video;
  showSlot('source',sourceAsset,video?!!w?.start_image||follows:m!=='image',follows?'VIDEO TO FOLLOW · OPTIONAL':video?(w?.image_required?'START IMAGE':'START IMAGE · OPTIONAL'):op==='edit'?'IMAGE TO CHANGE':'SOURCE IMAGE',follows?'The new clip follows this clip\'s motion and outlines. Choose one from the gallery, or open a clip in Gallery and choose Restyle.':video?'The clip opens on this image. Choose or drop a file here, or open an image in Gallery and choose Animate.':'Choose or drop a file here, or open an image in Gallery and use its buttons.');
  // A video to follow comes from the gallery; Import files brings an outside one in first.
  $('#source-upload').hidden=follows;
  showReferences(video||m==='image'?w:null);
  showAdapters(w);showEmbeddings();
  showSlot('end',endAsset,video&&!!w?.end_image,'END IMAGE · OPTIONAL','The clip finishes on this image. Choose or drop a file here; use it alone or with a start image.');
  $('#variation-controls').hidden=!variation;$('#denoise-controls').hidden=op!=='refine';$('#upscale-controls').hidden=!upscale;
  $('#direction-controls').hidden=upscale;$('#sampler-controls').hidden=upscale;$('#prompt').disabled=upscale;
  for(const id of ['seed','random-seed','workflow','model','dimensions'])$('#'+id).disabled=variation;
  $('#count').disabled=!!editingJob;
  $('#dimensions').disabled=variation||op==='edit'||op==='ref2img';
  $('#refinement-controls').hidden=!$('#refinement-enabled').checked;
  const labels={txt2img:'Generate image ↗',ref2img:'Generate image ↗',variation:'Generate variation ↗',refine:'Refine image ↗',upscale:'Upscale image ↗',img2vid:'Animate image ↗',edit:'Edit image ↗'};
  $('#generate-button').textContent=editingJob?'Save changes to queued job ↗':video?'Generate video ↗':labels[op];$('#operation-caption').textContent=op==='txt2img'?'Create something new':op==='ref2img'?`Reference images preserved · result saved separately, in the shape of ${referenceTag(w,1)}`:op==='edit'?'An editing model follows your instruction · original preserved':op==='refine'?'An image model redraws the whole picture · original preserved':video?'Source images preserved · clip saved separately':'Original preserved · result saved separately';
  const feature=toolCapabilities[op],ref=workflows.find(w=>w.id===$('#refinement-workflow').value);
  $('#generate-button').disabled=busy||editLocked||(op!=='txt2img'&&(!(sourceAsset||endAsset||referenceAssets.some(Boolean))||!feature?.available))||(!upscale&&!w?.available)||(op==='refine'&&(w?.id==='flux-schnell'||w?.media==='video'||!redraws(w?.id)))||(op==='img2vid'&&!w?.start_image)||(video&&!!w?.image_required&&op==='txt2img')||(op==='edit'&&!w?.source_image)||(['txt2img','refine'].includes(op)&&!!w?.source_image)||(!upscale&&!video&&$('#refinement-enabled').checked&&!ref?.available);
  $('#upscale-description').textContent=sourceAsset?`Output: ${sourceAsset.width*Number($('#upscale-factor').value)} × ${sourceAsset.height*Number($('#upscale-factor').value)}. RealESRGAN renders at 4×, then resizes for a 2× result.`:'';
  for(const [id,label] of [['variation-strength','variation-label'],['denoise','denoise-label'],['refinement-denoise','refinement-label']])$('#'+label).textContent=Number($('#'+id).value).toFixed(2);
}
// A source that has since left the library is dropped; the rest of the settings still load.
const findAsset=id=>id?api('/assets/'+id).catch(()=>null):null;
async function restoreRecipe(r){sourceAsset=await findAsset(r.source_asset_id);endAsset=await findAsset(r.end_asset_id);referenceAssets=(await Promise.all((r.reference_asset_ids||[]).map(findAsset))).filter(Boolean);loadRecipe(r);}
async function startImageTool(op,asset=selected){
  // "Use as reference" starts a reference list with the image; every other tool takes the item as its source.
  endEditing(false);sourceAsset=op==='ref2vid'?null:asset;endAsset=null;referenceAssets=op==='ref2vid'?[asset]:[];const r={...asset.recipe,operation:op,source_asset_id:asset.id,end_asset_id:null,variation_seed:'-1',count:1};
  if(op==='refine'){r.refinement=null;if(['flux-schnell','upscale','import'].includes(r.workflow)||r.operation==='frame'||workflows.find(w=>w.id===r.workflow)?.media==='video'||workflows.find(w=>w.id===r.workflow)?.source_image||!redraws(r.workflow)){r.workflow='sdxl';r.model='';r.steps=null;r.cfg=null;}const scale=Math.min(1,1536/Math.max(asset.width,asset.height));r.width=Math.max(256,Math.round(asset.width*scale/64)*64);r.height=Math.max(256,Math.round(asset.height*scale/64)*64);}
  if(op==='edit'){const w=workflows.find(w=>w.source_image&&w.available)||workflows.find(w=>w.source_image);Object.assign(r,{workflow:w?.id||r.workflow,model:'',steps:null,cfg:null,refinement:null,negative:'',emphasis:[],seed:'-1',prompt:''});}
  if(op==='img2vid'){const w=workflows.find(w=>w.start_image&&w.available)||workflows.find(w=>w.start_image);Object.assign(r,{workflow:w?.id||r.workflow,model:'',steps:null,cfg:null,width:null,height:null,frames:null,refinement:null,negative:'',emphasis:[],seed:'-1'});if(asset.recipe.operation==='import')r.prompt='';}
  if(op==='ref2vid'||op==='vid2vid'){const w=workflows.find(w=>w.reference_images&&w.media==='video'&&w.available)||workflows.find(w=>w.reference_images&&w.media==='video');Object.assign(r,{workflow:w?.id||r.workflow,model:'',steps:null,cfg:null,width:null,height:null,frames:null,refinement:null,negative:'',emphasis:[],seed:'-1'});if(op==='ref2vid'||asset.recipe.operation==='import')r.prompt='';}
  loadRecipe(r);if(op==='vid2vid')fitLength(asset);$('#viewer').close();tab('generate');
  if(!toolCapabilities[op]?.available)notice(toolCapabilities[op]?.issues?.join('; ')||'Connect to SPARK to use this operation.');else notice('');
}
$('#operation').onchange=run(async()=>{
  const m=mode(),before=$('#workflow').value;notice('');
  if(m==='variation'){await startImageTool('variation',sourceAsset);return;}
  // A new image starts from the workflow's own canvas list, not a size left over from a reused result.
  if(m==='image')optionsWorkflow='';
  setMode(m);
  if($('#workflow').value!==before){$('#steps').value='';$('#cfg').value='';}
  setModelOptions($('#workflow').value);
  if(m==='refine'&&sourceAsset)fitRefineCanvas(sourceAsset);
  saveDraft();});
async function attachFile(file,slot){
  const form=new FormData();form.append('file',file);const asset=await api('/assets/import','POST',form);
  if(slot==='end')endAsset=asset;
  else if(slot==='reference')setReference(asset);
  else{sourceAsset=asset;if(mode()==='refine')fitRefineCanvas(asset);}
  updateOperation();saveDraft();await refreshGallery();
}
// Import files (_plans/branches.md): images and MP4 videos, one at a time, each getting a Branches tree of its own.
async function importFiles(files){
  files=[...files];if(!files.length)return;
  const refused=[];let done=0;
  for(const [i,file] of files.entries()){
    notice(`Importing ${i+1} of ${files.length}: ${file.name}…`);
    const form=new FormData();form.append('file',file);
    const video=file.type.startsWith('video/')||/\.(mp4|m4v|mov|webm|mkv|avi)$/i.test(file.name);
    if(!video&&!file.type.startsWith('image/')){refused.push(`${file.name} (not an image or an MP4 video)`);continue;}
    try{await api(video?'/assets/import-video':'/assets/import?branch=true','POST',form);done++;}
    catch(e){refused.push(`${file.name} (${e.message})`);}
  }
  notice(`Imported ${count(done,'file','files')}.`+(refused.length?` Not imported: ${refused.join('; ')}`:''));
  await refreshGallery();
  if(!$('#branches').hidden)await showBranches();
}
for(const button of document.querySelectorAll('.import-files'))button.onclick=()=>$('#import-picker').click();
$('#import-picker').onchange=e=>{const files=[...e.target.files];e.target.value='';run(importFiles)(files);};
// The file in a picker's change event; the picker is cleared so choosing the same file again still fires.
function pickedFile(e){const file=e.target.files[0];e.target.value='';return file;}
// Any box that takes an image also takes a file dragged onto it from Explorer.
function dropZone(node,onFile){
  const hasFiles=e=>e.dataTransfer.types.includes('Files');
  node.addEventListener('dragover',e=>{if(!hasFiles(e))return;e.preventDefault();e.dataTransfer.dropEffect='copy';node.classList.add('drop-target');});
  node.addEventListener('dragleave',e=>{if(!node.contains(e.relatedTarget))node.classList.remove('drop-target');});
  node.addEventListener('drop',run(async e=>{
    if(!hasFiles(e))return;e.preventDefault();node.classList.remove('drop-target');
    const file=e.dataTransfer.files[0];
    if(!file.type.startsWith('image/'))throw new Error(`${file.name} is not an image file`);
    await onFile(file);
  }));
}
// A file dropped beside a box would otherwise make the browser leave PixAnvil to display it.
for(const type of ['dragover','drop'])window.addEventListener(type,e=>{if(e.dataTransfer.types.includes('Files'))e.preventDefault();});
// Import anywhere in Gallery or the Branches tree picker, including their Import files buttons.
// Listen on the containing view once so a drop on a button or card never imports twice.
for(const area of [$('#gallery'),$('#tree-picker')]){
  let entered=0;
  const hasFiles=e=>e.dataTransfer?.types.includes('Files');
  const clear=()=>{entered=0;area.classList.remove('drop-target');};
  area.addEventListener('dragenter',e=>{if(!hasFiles(e))return;entered++;area.classList.add('drop-target');});
  area.addEventListener('dragover',e=>{if(!hasFiles(e))return;e.preventDefault();e.dataTransfer.dropEffect='copy';});
  area.addEventListener('dragleave',()=>{if(entered>0&&--entered===0)clear();});
  area.addEventListener('drop',e=>{
    if(!hasFiles(e))return;e.preventDefault();e.stopPropagation();clear();
    run(importFiles)([...e.dataTransfer.files]);
  });
  window.addEventListener('dragend',clear);
  window.addEventListener('drop',clear);
}
$('#source-file').onchange=run(e=>{const file=pickedFile(e);if(file)return attachFile(file,'source');});$('#end-file').onchange=run(e=>{const file=pickedFile(e);if(file)return attachFile(file,'end');});
dropZone($('#source-card'),file=>attachFile(file,'source'));dropZone($('#end-card'),file=>attachFile(file,'end'));
$('#reference-file').onchange=run(e=>{const file=pickedFile(e);if(file)return attachFile(file,'reference');});dropZone($('#reference-card'),file=>attachFile(file,'reference'));
// Any image slot can also be filled from the gallery, without exporting and re-importing a file.
let pickerSlot='source',pickerOffset=0,pickerTimer=null;
// The source slot of a workflow that follows a video lists clips; every other slot lists images.
const pickerMedia=()=>pickerSlot==='source'&&videoMode()&&chosenWorkflow()?.control_video?'video':'image';
async function openPicker(slot){
  pickerSlot=slot;
  $('#picker-title').textContent=slot==='end'?'Choose the end image':slot==='reference'?'Choose a reference image':pickerMedia()==='video'?'Choose the video to follow':$('#source-title').textContent.startsWith('START')?'Choose the start image':'Choose the source image';
  $('#picker-search').value='';
  await loadPicker();
  $('#picker-dialog').showModal();
  $('#picker-search').focus();
}
async function loadPicker(append=false){
  if(!append){pickerOffset=0;$('#picker-grid').replaceChildren();}
  const response=await api(`/assets?media=${pickerMedia()}&limit=48&offset=${pickerOffset}&q=${encodeURIComponent($('#picker-search').value)}`);
  pickerOffset+=response.items.length;
  for(const a of response.items){
    const item=el('button','picker-item');item.type='button';item.title=`${a.recipe.prompt} · ${a.width} × ${a.height}`;
    const img=el('img');img.src=`/api/assets/${a.id}/thumbnail`;img.alt=a.recipe.prompt;img.loading='lazy';item.append(img);
    item.onclick=()=>pickImage(a);
    $('#picker-grid').append(item);
  }
  $('#picker-empty').hidden=pickerOffset>0;
  $('#picker-more').hidden=pickerOffset>=response.total;
}
function pickImage(asset){
  if(pickerSlot==='end')endAsset=asset;
  else if(pickerSlot==='reference')setReference(asset);
  else{sourceAsset=asset;if(mode()==='refine')fitRefineCanvas(asset);}
  $('#picker-dialog').close();
  updateOperation();if(isVideo(asset))fitLength(asset);saveDraft();
}
$('#pick-source').onclick=run(()=>openPicker('source'));
$('#pick-end').onclick=run(()=>openPicker('end'));
$('#close-picker').onclick=()=>$('#picker-dialog').close();
$('#picker-more').onclick=run(()=>loadPicker(true));
$('#picker-search').oninput=()=>{clearTimeout(pickerTimer);pickerTimer=setTimeout(run(()=>loadPicker()),250);};
$('#clear-end').onclick=()=>{endAsset=null;updateOperation();saveDraft();};
$('#clear-source').onclick=()=>{sourceAsset=null;if(mode()==='variation'){setMode('image');setModelOptions($('#workflow').value);}updateOperation();saveDraft();};
for(const id of ['variation-strength','denoise','refinement-denoise','upscale-factor','refinement-enabled'])$('#'+id).oninput=()=>{updateOperation();saveDraft();};
$('#refinement-workflow').onchange=()=>{refinementModels();updateOperation();saveDraft();};
function updateLabels(){$('#quality-label').textContent=profiles[+$('#quality').value].replace(/^./,c=>c.toUpperCase());$('#weight-label').textContent=Number($('#emphasis-weight').value).toFixed(2)+'×';}
$('#quality').oninput=()=>{updateLabels();$('#steps').value='';$('#cfg').value='';saveDraft();};$('#emphasis-weight').oninput=()=>{updateLabels();saveDraft();};$('#workflow').onchange=()=>{if(videoMode())$('#refinement-enabled').checked=false;setModelOptions($('#workflow').value);$('#steps').value='';$('#cfg').value='';saveDraft();};
$('#generation-form').addEventListener('input',()=>{if(workflows.length)saveDraft();});
$('#random-seed').onclick=()=>{$('#seed').value='-1';saveDraft();};
// Editing a queued job reuses the Generate form. The server refuses the save once the job has started,
// and the form locks as soon as the job is seen leaving the queue.
async function editJob(j){
  if(!editingJob)stashedDraft=localStorage.getItem('pixanvil-draft');
  editingJob=j.id;editLocked=false;
  await restoreRecipe(j.recipe);$('#count').value=1;
  $('#job-dialog').close();tab('generate');showEditing();
}
function showEditing(){
  $('#edit-banner').hidden=!editingJob;$('#edit-banner').classList.toggle('locked',editLocked);
  $('#edit-status').textContent=editLocked?'This job has started, so its settings are locked. Stop editing to return to your draft.':'Editing a queued job. Changes apply only when you save them.';
  $('#generation-fields').disabled=editLocked;
  if(workflows.length)updateOperation();
}
// Leave edit mode. With restore, the draft the user had before editing comes back.
async function endEditing(restore=true){
  if(!editingJob)return;
  editingJob=null;editLocked=false;showEditing();
  const draft=stashedDraft;stashedDraft=null;
  if(restore&&draft)await restoreRecipe(JSON.parse(draft));
}
async function saveJobEdit(){
  busy=true;updateOperation();
  try{await api('/jobs/'+editingJob,'PUT',data());}
  catch(e){await refreshJobs();throw e;}
  finally{busy=false;updateOperation();}
  await endEditing();notice('Saved changes to the queued job.');tab('live');await refreshJobs();
}
// The form locks once the job being edited is no longer waiting in the queue.
function checkEditing(jobs){
  if(!editingJob||editLocked)return;
  if(jobs.find(j=>j.id===editingJob)?.state!=='queued'){editLocked=true;showEditing();}
}
$('#stop-editing').onclick=run(()=>endEditing());
$('#example-prompt').onclick=()=>{$('#prompt').value='Create a high quality image of a young, handsome teenage water knight casting a powerful water spell. Sleeveless armor, cinematic lighting';saveDraft();};
$('#generation-form').onsubmit=run(async e=>{e.preventDefault();if(editingJob)return saveJobEdit();busy=true;$('#generate-button').disabled=true;try{const response=await api('/jobs','POST',data());notice(`Queued ${response.jobs.length} ${response.jobs[0].recipe.media==='video'?'video':'image'}(s). You can keep browsing; results save automatically.`);await refreshJobs();}finally{busy=false;setModelOptions($('#workflow').value,$('#model').value);}});
// How the gallery is shown: '' one card per item, 'batch' or 'takes' stacked. Remembered in this browser only.
let galleryGroup='';
try{galleryGroup=localStorage.getItem('pixanvil.galleryGroup')||'';}catch{}
if(!['','batch','takes'].includes(galleryGroup))galleryGroup='';
$('#gallery-group').value=galleryGroup;
$('#gallery-group').onchange=run(async()=>{
  galleryGroup=$('#gallery-group').value;
  try{localStorage.setItem('pixanvil.galleryGroup',galleryGroup);}catch{}
  await refreshGallery();
});
// A stack opens in the set viewer: a batch shows what one submission made, a take set every clip between the same
// two images, in take order, with the preferred take marked and Make preferred available, as in Branches.
async function openGalleryGroup(group){
  const takes=group.kind==='takes';
  const load=async()=>(await api(`/assets/group?kind=${group.kind}&key=${encodeURIComponent(group.key)}`)).items;
  const toItem=a=>({id:a.id,seen:a.seen,take:a.take,video:isVideo(a),seconds:isVideo(a)?clipSeconds(a.recipe):null,prompt:a.recipe.prompt,
    thumbnail:`/api/assets/${a.id}/thumbnail`,file:`/api/assets/${a.id}/file`});
  const view=found=>{
    const items=found.map(toItem);
    return {title:takes?'TAKE SET':'BATCH',noun:takes?'take':'item',items,preferredId:found.find(a=>a.preferred)?.id,
      label:takes?setNumber:item=>`${item.video?'Clip':'Image'} ${items.indexOf(item)+1}`,
      hint:takes?null:'Click an item to show it. Shift-click or Ctrl-click to select several.',
      prefer:takes?item=>api('/branches/pairs','PUT',{clip_id:item.id,preferred:true}):null,viewLabel:'Open in viewer',
      reload:async()=>{const next=await load();return next.length?view(next):null;},
      closed:()=>refreshGallery()};
  };
  const found=await load();
  if(found.length)openSetViewer(view(found));
}
// Every gallery item loaded so far, failed jobs included, in the order shown (Store.assets with failed=true).
let galleryItems=[];
async function refreshGallery(append=false){if(!append)offset=0;const response=await api(`/assets?limit=48&offset=${offset}&favorites=${favorites}&group=${galleryGroup}&failed=true&q=${encodeURIComponent($('#search').value)}`);total=response.total;galleryItems=append?[...galleryItems,...response.items]:response.items;assets=galleryItems.filter(a=>a.kind!=='failed');offset=galleryItems.length;const failedCount=response.failed||0,shown=total-failedCount;$('#image-count').textContent=`${shown} ${galleryGroup?'card':'image'}${shown===1?'':'s'}`+(failedCount?` · ${failedCount} failed`:'');$('#empty-gallery').hidden=total>0;$('#load-more').hidden=offset>=total;const grid=$('#gallery-grid');grid.replaceChildren();for(const a of galleryItems){if(a.kind==='failed'){grid.append(failedCard(a));continue;}const card=el('button','card');card.setAttribute('aria-label',a.recipe.prompt);const imgWrap=el('div','card-image');const img=el('img');img.src=`/api/assets/${a.id}/thumbnail`;img.alt=a.recipe.prompt;img.loading='lazy';imgWrap.append(img);if(a.favorite)imgWrap.append(el('span','heart','♥'));if(isVideo(a))imgWrap.append(el('span','play',`▶ ${clipSeconds(a.recipe)}s`));const stack=a.group?.count>1;card.dataset.assetId=a.id;const fresh=a.group?a.group.unseen:a.seen?0:1;if(fresh){card.classList.add('unseen');imgWrap.append(el('span','new-badge',stack?`${fresh} new`:'New'));}if(a.group)card.dataset.groupKey=a.group.key;if(stack){card.classList.add('stack');imgWrap.append(el('span','stack-count',`×${a.group.count}`));card.setAttribute('aria-label',`${a.group.kind==='batch'?'Batch':'Take set'} of ${a.group.count}: ${a.recipe.prompt}`);}const text=el('div','card-text');text.append(el('strong','',a.recipe.prompt),el('span','',`${a.width} × ${a.height}`));card.append(imgWrap,text,el('small','',`${a.recipe.workflow} / ${new Date(a.created).toLocaleDateString()}`));card.onclick=stack?run(()=>openGalleryGroup(a.group)):()=>openAsset(a);grid.append(card);}renderPending();run(refreshUnseen)();if(!favorites&&!$('#search').value){if(assets.length)showLatest(assets[0]);else if(latestId===''){$('#latest-preview').replaceChildren(...latestPlaceholder.map(n=>n.cloneNode(true)));$('#latest-caption').textContent='';}}}
// A failed job's card: the start image it showed while queued, dimmed, with a red cross (a dark tile when it had no
// image). It stays until the job is deleted; clicking it opens the job's details, with its error, Reuse settings and Delete.
function failedCard(item){
  const j=item.job,r=j.recipe,card=el('button','card failed'),frame=el('div','card-image'),source=r.source_asset_id||r.end_asset_id||r.reference_asset_ids?.[0];
  card.setAttribute('aria-label','Failed job: '+r.prompt);card.dataset.jobId=j.id;card.title=(j.error||'Failed').split('\n')[0];
  if(source){const img=el('img');img.src=`/api/assets/${source}/thumbnail`;img.alt='';img.loading='lazy';img.onerror=()=>img.remove();frame.append(img);}
  frame.append(el('span','failed-mark','✕'),el('span','state','Failed'));
  const text=el('div','card-text');text.append(el('strong','',r.prompt),el('span','',r.media==='video'?'video':'image'));
  card.append(frame,text,el('small','',`${r.workflow} / failed ${new Date(item.created).toLocaleDateString()}`));
  card.onclick=()=>openJob(j);
  return card;
}
// The Live tab's empty state, restored when its last result is deleted.
const latestPlaceholder=[...$('#latest-preview').childNodes].map(n=>n.cloneNode(true));
// The Activity tab shows the newest result: a clip plays in place, an image opens in the viewer.
function showLatest(a){
  if(a.id===latestId)return;latestId=a.id;latestAsset=a;let node;
  if(!$('#live').hidden)markSeen([a]);
  if(isVideo(a)){node=withSound(el('video'));node.controls=true;node.loop=true;node.playsInline=true;node.poster=`/api/assets/${a.id}/thumbnail`;node.src=`/api/assets/${a.id}/file`;}
  else{node=el('img');node.src=`/api/assets/${a.id}/image`;node.alt=a.recipe.prompt;node.onclick=()=>openAsset(a);}
  $('#latest-preview').replaceChildren(node);$('#latest-caption').textContent=`Latest · ${a.recipe.workflow} · ${a.recipe.prompt.slice(0,160)}`;
}
// Small pictures of the images a job was given: its source, or a clip's start and end image.
function inputThumbs(r){
  const box=el('div','job-inputs');
  for(const [id,label] of [[r.source_asset_id,r.operation==='img2vid'?'START':r.operation==='vid2vid'?'VIDEO':'SOURCE'],[r.end_asset_id,'END'],...(r.reference_asset_ids||[]).map((id,i)=>[id,`PICTURE ${i+1}`])]){
    if(!id)continue;
    const figure=el('figure'),img=el('img');img.src=`/api/assets/${id}/thumbnail`;img.alt=label.toLowerCase()+' image';img.loading='lazy';
    // An image that has since left the library simply drops out.
    img.onerror=()=>figure.remove();
    figure.append(img,el('figcaption','',label));box.append(figure);
  }
  return box;
}
// The gallery group a job's result will join, as Store.GROUP_KEYS works it out; in the Individual view, its own.
function pendingGroupKey(j){
  const r=j.recipe;
  if(galleryGroup==='batch')return r.batch||j.id;
  if(galleryGroup==='takes'&&r.media==='video'&&r.source_asset_id&&r.end_asset_id)return `${r.source_asset_id}>${r.end_asset_id}`;
  return j.id;
}
// A job's progress in a few words, such as "Sampling 6/8".
function progressWords(j){
  const p=j.progress;
  if(j.state==='queued')return 'Queued';
  if(j.state==='unknown')return 'Needs attention';
  if(!p?.connected||!p.stage)return 'Rendering';
  return Number.isFinite(p.max)&&p.max>0?`${p.stage} ${p.value}/${p.max}`:p.stage;
}
// Under a gallery stack with more on the way: how far the running job has got, with its bar, and how many wait behind it.
function onTheWay(jobs){
  const running=jobs.filter(j=>j.state!=='queued'),queued=jobs.length-running.length;
  const parts=running.map(progressWords);
  if(queued)parts.push(running.length?`${queued} queued behind it`:`${queued} queued`);
  const box=el('div','stack-pending',`On the way: ${parts.join(' · ')}`);
  const p=running.map(j=>j.progress).find(p=>p?.connected&&Number.isFinite(p.max)&&p.max>0);
  if(p){const bar=el('progress');bar.max=p.max;bar.value=p.value;bar.setAttribute('aria-label',p.stage+' progress');box.append(bar);}
  return box;
}
// Jobs that have not produced a result yet appear at the front of the gallery as placeholders. In the Batches and
// Take sets views they group like finished items: a group that already has a card in the gallery gets an
// "On the way" line on it; otherwise one placeholder stands for the group, showing its furthest-along job.
function renderPending(){
  const grid=$('#gallery-grid');grid.querySelectorAll('.card.pending, .stack-pending').forEach(n=>n.remove());
  if(favorites||$('#search').value)return;
  const groups=new Map();
  // Reverse queue order: the job to run last comes first and the running job sits next to the finished results, so
  // a job moved to the front moves its card at once. With nothing moved this is newest first, like the results.
  for(const j of queueOrder(activeJobs).reverse()){const key=pendingGroupKey(j);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(j);}
  const cards=[];
  for(const [key,jobs] of groups){
    const shown=galleryGroup&&grid.querySelector(`.card[data-group-key="${CSS.escape(key)}"]`);
    if(shown){shown.append(onTheWay(jobs));continue;}
    // The group's furthest-along job: the one running, else the next to start (last in this reversed order).
    const j=jobs.find(job=>job.state!=='queued')||jobs.at(-1);
    const card=el('div','card pending'),frame=el('div','card-image'),source=j.recipe.source_asset_id||j.recipe.end_asset_id||j.recipe.reference_asset_ids?.[0];
    card.tabIndex=0;card.setAttribute('role','button');card.setAttribute('aria-label','Show job details: '+j.recipe.prompt);
    card.onclick=()=>openJob(j);card.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();openJob(j);}};
    if(source){const img=el('img');img.src=`/api/assets/${source}/thumbnail`;img.alt='';img.onerror=()=>img.remove();frame.append(img);}
    frame.append(el('span','state',j.state==='queued'?'Queued':j.state==='unknown'?'Needs attention':'Rendering'),progressView(j));
    const text=el('div','card-text');text.append(el('strong','',j.recipe.prompt),el('span','',j.recipe.media==='video'?'video':'image'));
    card.append(frame,text,el('small','',`${j.recipe.workflow} / on its way`));
    if(jobs.length>1){
      card.classList.add('stack');frame.append(el('span','stack-count',`×${jobs.length}`));
      const more=jobs.length-1,group=galleryGroup==='batch'?'this batch':'this take set';
      card.append(el('small','stack-pending',j.state==='queued'?`${more} more queued in ${group}`:`${more} more in ${group} queued behind it`));
    }
    cards.push(card);
  }
  grid.prepend(...cards);$('#empty-gallery').hidden=total>0||cards.length>0;
}
let searchTimer;$('#search').oninput=()=>{clearTimeout(searchTimer);searchTimer=setTimeout(run(()=>refreshGallery()),250);};$('#favorites').onclick=run(async()=>{favorites=true;$('#favorites').classList.add('selected');$('#all-images').classList.remove('selected');await refreshGallery();});$('#all-images').onclick=run(async()=>{favorites=false;$('#all-images').classList.add('selected');$('#favorites').classList.remove('selected');await refreshGallery();});$('#load-more').onclick=run(()=>refreshGallery(true));
function openAsset(a){selected=a;markSeen([a]);const video=isVideo(a),file=`/api/assets/${a.id}/file`;$('#full-image').hidden=video;$('#full-video').hidden=!video;
  viewerClip=video?{fps:a.recipe.fps}:null;
  if(video)api(`/assets/${a.id}/frames`).then(f=>{if(selected?.id===a.id)viewerClip={fps:f.fps};}).catch(()=>{});
  if(video){withSound($('#full-video'));if(!$('#full-video').src.endsWith(file)){$('#full-video').poster=`/api/assets/${a.id}/thumbnail`;$('#full-video').src=file;}}else{$('#full-video').removeAttribute('src');$('#full-image').src=file;$('#full-image').alt=a.recipe.prompt;}
  $('#image-prompt').textContent=a.recipe.prompt;$('#image-details').replaceChildren();const details={Operation:a.recipe.operation||'txt2img',Model:a.recipe.model,Seed:a.recipe.seed,Size:`${a.width} × ${a.height}`,Steps:a.recipe.steps,Guidance:a.recipe.cfg,Workflow:a.recipe.workflow,File:a.path};if(video)details.Length=`${clipSeconds(a.recipe)} s · ${a.recipe.frames} frames at ${a.recipe.fps} fps`;if(a.recipe.operation==='variation'){details['Variation seed']=a.recipe.variation_seed;details.Strength=a.recipe.variation_strength;}if(a.recipe.operation==='refine')details.Denoise=a.recipe.denoise;if(a.recipe.refinement)details['Second model']=a.recipe.refinement.model;if(a.recipe.loras?.length)details.LoRAs=a.recipe.loras.map(l=>`${shortName(l.name)} × ${l.weight}${l.enabled===false?' (off)':''}`).join(', ');if(a.recipe.hypernetworks?.length)details.Hypernetworks=a.recipe.hypernetworks.map(n=>`${shortName(n.name)} × ${n.weight}${n.enabled===false?' (off)':''}`).join(', ');if(a.recipe.embeddings?.length)details.Embeddings=a.recipe.embeddings.map(fileName).join(', ');for(const [k,v]of Object.entries(details)){ $('#image-details').append(el('dt','',k),el('dd','',String(v)));}$('#image-recipe').textContent=JSON.stringify(a.recipe,null,2);$('#download-image').href=file;$('#download-image').download=a.id+(video?'.mp4':'.png');$('#download-image').textContent=video?'Download MP4':'Download PNG';$('#refine-image').disabled=$('#upscale-image').disabled=$('#animate-image').disabled=$('#edit-image').disabled=$('#reference-image').disabled=video;$('#restyle-image').hidden=!video;$('#frame-image').hidden=!video;showFrameButtons(a);$('#reuse-image').disabled=a.recipe.operation==='sequence'||(video&&a.recipe.operation==='import');$('#favorite-image').textContent=a.favorite?'♥ Favorited':'♡ Favorite';$('#parent-image').hidden=!a.recipe.parent_asset_id;$('#vary-image').disabled=video||!['txt2img','variation'].includes(a.recipe.operation||'txt2img')||!redraws(a.recipe.workflow);run(updateBranchButton)(a);if(!$('#viewer').open)$('#viewer').showModal();}
// The open video's frame rate, read from its file (GET /api/assets/{id}/frames), for comma and period.
let viewerClip=null;
$('#viewer').addEventListener('keydown',e=>{
  if(![',','.'].includes(e.key)||$('#full-video').hidden||!viewerClip||e.target.closest('input,textarea,select')||e.ctrlKey||e.metaKey||e.altKey)return;
  e.preventDefault();stepFrame($('#full-video'),viewerClip,e.key==='.'?1:-1);
});
// Left and right arrows step through the gallery in its displayed order, loading more as needed.
$('#viewer').addEventListener('keydown',run(async e=>{
  if(!['ArrowLeft','ArrowRight'].includes(e.key)||e.target.closest('input,textarea,select'))return;
  e.preventDefault();
  const i=assets.findIndex(a=>a.id===selected?.id);if(i<0)return;
  const next=i+(e.key==='ArrowRight'?1:-1);
  if(next>=assets.length&&offset<total)await refreshGallery(true);
  if(next>=0&&next<assets.length)openAsset(assets[next]);
}));
$('#close-viewer').onclick=()=>$('#viewer').close();$('#viewer').addEventListener('close',()=>$('#full-video').pause());$('#reuse-image').onclick=run(async()=>{endEditing(false);await restoreRecipe(selected.recipe);$('#viewer').close();tab('generate');});$('#favorite-image').onclick=run(async()=>{selected=await api('/assets/'+selected.id,'PUT',{favorite:!selected.favorite,rating:selected.rating});openAsset(selected);await refreshGallery();});
$('#vary-image').onclick=run(()=>startImageTool('variation'));$('#refine-image').onclick=run(()=>startImageTool('refine'));$('#upscale-image').onclick=run(()=>startImageTool('upscale'));$('#animate-image').onclick=run(()=>startImageTool('img2vid'));$('#edit-image').onclick=run(()=>startImageTool('edit'));$('#reference-image').onclick=run(()=>startImageTool('ref2vid'));$('#restyle-image').onclick=run(()=>startImageTool('vid2vid'));
// A clip's first frame becomes an ordinary image, ready for Edit and then Animate.
$('#frame-image').onclick=run(async()=>{const frame=await api(`/assets/${selected.id}/first-frame`,'POST');await refreshGallery();openAsset(frame);});
$('#parent-image').onclick=run(async()=>openAsset(await api('/assets/'+selected.recipe.parent_asset_id)));
// Deleting a generated output and deleting its job are the same action: both remove the record and the files.
async function deleteRecord(path,question){
  if(!confirm(question))return false;
  const result=await api(path,'DELETE');
  for(const id of result.deleted_assets){if(sourceAsset?.id===id)sourceAsset=null;if(endAsset?.id===id)endAsset=null;referenceAssets=referenceAssets.filter(a=>a?.id!==id);if(latestId===id)latestId='';}
  if(workflows.length){updateOperation();saveDraft();}
  notice(result.leftover_files.length?`Deleted, but these files could not be removed: ${result.leftover_files.join(', ')}`:'');
  await Promise.all([refreshGallery(),refreshJobs()]);
  return true;
}
// Return the Generate form, the gallery search and the saved draft to a fresh visit's defaults.
function resetForm(){
  editingJob=null;editLocked=false;stashedDraft=null;showEditing();
  localStorage.removeItem('pixanvil-draft');
  sourceAsset=null;endAsset=null;referenceAssets=[];networkStack=[];optionsWorkflow='';
  $('#generation-form').reset();$('#search').value='';
  if(workflows.length){setMode('image','flux-dev');setModelOptions($('#workflow').value);refinementModels();}
  updateLabels();
}
// Start over: list everything the library holds, then delete it all once the user confirms.
function count(n,one,many){return `${n} ${n===1?one:many}`;}
function fileSize(bytes){const units=['bytes','KB','MB','GB','TB'];let i=0;while(bytes>=1024&&i<units.length-1){bytes/=1024;i++;}return i?`${bytes.toFixed(1)} ${units[i]}`:`${bytes} bytes`;}
$('#open-wipe').onclick=run(async()=>{
  const s=await api('/library/summary');
  $('#wipe-summary').replaceChildren(...[
    count(s.jobs,'history entry','history entries')+', including their prompts and recipes',
    count(s.generated,'generated image or video','generated images and videos'),
    count(s.imported,'imported image','imported images'),
    count(s.inputs,'saved source image','saved source images')+' used by image and video tools',
    `${fileSize(s.bytes)} of files in total`,
  ].map(t=>el('li','',t)));
  const empty=!s.jobs&&!s.generated&&!s.imported&&!s.inputs;
  $('#wipe-blocked').hidden=!s.busy&&!empty;
  $('#wipe-blocked').textContent=s.busy?`${count(s.busy,'job','jobs')} may still be running on ComfyUI. Wait for ${s.busy===1?'it':'them'} to finish, or abandon ${s.busy===1?'it':'them'} in History, then try again.`:'There is nothing to delete.';
  $('#confirm-wipe').disabled=Boolean(s.busy)||empty;
  $('#wipe-dialog').showModal();
});
$('#close-wipe').onclick=$('#cancel-wipe').onclick=()=>$('#wipe-dialog').close();
$('#confirm-wipe').onclick=run(async()=>{
  const r=await api('/library','DELETE');
  latestId='';resetForm();
  $('#wipe-dialog').close();
  notice(r.leftover_files.length?`Deleted, but these files could not be removed: ${r.leftover_files.join(', ')}`:`Deleted ${count(r.deleted_jobs,'history entry','history entries')}, ${count(r.deleted_assets,'output','outputs')} and ${count(r.deleted_inputs,'saved source image','saved source images')}.`);
  await Promise.all([refreshGallery(),refreshJobs()]);
});
$('#delete-image').onclick=run(async()=>{
  const a=selected,kind=isVideo(a)?'video':'image';
  const others=a.job_id?((await api('/jobs/'+a.job_id).catch(()=>null))?.outputs.length||1)-1:0;
  const question=a.job_id?`Delete this ${kind} and its history entry${others?`, along with ${others} other output${others===1?'':'s'} from the same job`:''}? The files are removed from your library.`:`Delete this imported ${kind}? The file is removed from your library.`;
  if(await deleteRecord('/assets/'+a.id,question))$('#viewer').close();
});
async function refreshPresets(){presets=(await api('/presets')).items;const selectedId=$('#preset-select').value;$('#preset-select').replaceChildren(el('option','','Load a preset…'));$('#preset-select').firstChild.value='';for(const p of presets){const option=el('option','',p.name);option.value=p.id;$('#preset-select').append(option);}$('#preset-select').value=selectedId;}
$('#save-preset').onclick=run(async()=>{const name=prompt('Name this prompt preset');if(!name)return;const id=$('#preset-select').value;await api('/presets','POST',{name,data:data(),id:presets.find(p=>p.id===id)?.name===name?id:null});await refreshPresets();notice('Preset saved.');});$('#preset-select').onchange=()=>{const p=presets.find(p=>p.id===$('#preset-select').value);if(p)loadRecipe({...data(),prompt:p.data.prompt,negative:p.data.negative,emphasis:p.data.emphasis});};$('#delete-preset').onclick=run(async()=>{const id=$('#preset-select').value;if(!id)return;await api('/presets/'+id,'DELETE');await refreshPresets();});
function progressView(j){
  const box=el('div','render-progress'),p=j.progress;
  if(!p)return box;
  const measured=p.connected&&Number.isFinite(p.max)&&p.max>0;
  const label=!p.connected?'Live progress reconnecting…':measured?`${p.stage} · ${p.value} / ${p.max} · ${p.percent}%`:p.stage;
  box.append(el('small','progress-label',label));
  if(measured){const bar=el('progress');bar.max=p.max;bar.value=p.value;bar.setAttribute('aria-label',p.stage+' progress');box.append(bar);}
  return box;
}
// Job details for the Live tab: what was asked for, when, where it stands in the queue, and how far it has got.
let openJobId=null;
function openJob(j){openJobId=j.id;showJob(j,activeJobs);$('#job-dialog').showModal();}
const jobStatus={queued:'Waiting in the queue',submitting:'Sending to ComfyUI',running:'Rendering now',collecting:'Saving results',unknown:'Needs attention: ComfyUI may still be working on it',complete:'Finished',failed:'Failed',cancelled:'Cancelled',abandoned:'Abandoned'};
// Unfinished jobs in the order they run (as Store.active orders them): those already handed to ComfyUI, then queued jobs
// moved to the front, the most recently moved first, then the other queued jobs in the order they were queued.
function queueOrder(jobs){
  return [...jobs].sort((a,b)=>(a.state==='queued')-(b.state==='queued')||!a.queue_first-!b.queue_first
    ||(b.queue_first||'').localeCompare(a.queue_first||'')||a.created.localeCompare(b.created));
}
// How many jobs run before this one.
function jobsAhead(j,active){return queueOrder(active).findIndex(a=>a.id===j.id);}
// Why a job cannot be moved to the front of the queue, or null when it can: it must be waiting with another job
// waiting ahead of it.
function frontBlocked(j,active){
  if(j.state!=='queued')return 'Only a job still waiting in the queue can be moved to the front';
  return queueOrder(active).find(a=>a.state==='queued')?.id===j.id?'Already the next job to start':null;
}
// ⇡ Move to front (_plans/queue.md), shown only where it can be used. It never opens the job it sits on.
function frontButton(j,active){
  if(frontBlocked(j,active))return null;
  const b=el('button','quiet','⇡ Move to front');b.type='button';
  b.title='Start this job next, as soon as the job running now finishes';
  b.addEventListener('keydown',e=>e.stopPropagation());
  b.onclick=run(async e=>{e.stopPropagation();await api(`/jobs/${j.id}/front`,'POST');await refreshJobs();});
  return b;
}
// Under a failed job's error, when it looks like the GPU: whether ComfyUI can still reach it, and the fix if not.
function gpuNote(j){
  if(j.state!=='failed'||!GPU_ERROR.test(j.error||''))return [];
  const note=el('div','gpu-note'),text=el('p','muted','Checking whether ComfyUI on SPARK can still reach the GPU…');note.append(text);
  checkGpu(j).then(check=>{
    if(check.state==='lost'){
      text.className='error';text.textContent=LOST_GPU;
      const b=el('button','quiet',restartAction.label);b.type='button';b.title=restartAction.title;b.onclick=restartAction.onClick;note.append(b);
    }else text.textContent=check.state==='ok'
      ?'ComfyUI on SPARK can reach the GPU now, so this failure has another cause (or ComfyUI has been restarted since).'
      :`Could not check whether ComfyUI can reach the GPU: ${check.detail}`;
  });
  return [note];
}
function showJob(j,active){
  const r=j.recipe,ahead=jobsAhead(j,active);
  const details={
    Status:jobStatus[j.state]||j.state,
    Queue:j.state==='queued'?(ahead?`${count(ahead,'job','jobs')} ahead of it`:'Next up'):null,
    Submitted:new Date(j.created).toLocaleString(),
    Operation:r.operation||'txt2img',Workflow:r.workflow,Model:r.model,Seed:r.seed,
    Size:r.width&&r.height?`${r.width} × ${r.height}`:null,
    Length:r.media==='video'&&r.frames?`${clipSeconds(r)} s · ${r.frames} frames at ${r.fps} fps`:null,
    Steps:r.steps,Guidance:r.cfg,
    Denoise:['refine','edit'].includes(r.operation)?r.denoise:null,
    Strength:r.operation==='variation'?r.variation_strength:null,
    Scale:r.operation==='upscale'?`${r.scale}×`:null,
    Negative:r.negative,
  };
  const list=el('dl');
  for(const [k,v] of Object.entries(details))if(v!==null&&v!==undefined&&v!=='')list.append(el('dt','',k),el('dd','',String(v)));
  $('#job-title').textContent=r.prompt||'Untitled job';
  $('#job-body').replaceChildren(progressView(j),...(j.error?[el('p','error',j.error)]:[]),...gpuNote(j),inputThumbs(r),list);
  // The same buttons for every job, so the window looks the same whatever its state: those that do not apply are greyed
  // out, saying why.
  const button=(label,why,title,action)=>{
    const b=el('button','quiet',label);b.disabled=!!why;b.title=why||title;
    if(!why)b.onclick=run(action);return b;
  };
  const queued=j.state==='queued',live=['submitting','running','collecting','unknown'].includes(j.state),n=j.outputs.length;
  $('#job-actions').replaceChildren(
    button('Reuse settings',null,j.state==='failed'?'Open Generate with the settings this job failed with, to try again or change them':'Open Generate with this job\'s settings, to run it again or change it',
      async()=>{endEditing(false);await restoreRecipe(r);$('#job-dialog').close();tab('generate');}),
    button('Edit settings',queued?null:'Only a job still waiting in the queue can be edited','Change this job\'s settings before it starts. It keeps its place in the queue',()=>editJob(j)),
    button('⇡ Move to front',frontBlocked(j,active),'Start this job next, as soon as the job running now finishes',
      async()=>{await api(`/jobs/${j.id}/front`,'POST');await refreshJobs();}),
    j.state==='unknown'
      ?button('Abandon local job',null,'Stop tracking this job here. ComfyUI may still finish it on SPARK',async()=>{await api(`/jobs/${j.id}/abandon`,'POST');await refreshJobs();})
      :button('Cancel queued',queued?null:'Only a job still waiting in the queue can be cancelled','Take this job out of the queue before it starts',async()=>{await api(`/jobs/${j.id}/cancel`,'POST');await refreshJobs();}),
    button('Delete',live?'ComfyUI may still be working on this job: wait for it to finish, or abandon it first':null,'Delete this job from History, with any images or clips it made',
      async()=>{if(await deleteRecord('/jobs/'+j.id,n?`Delete this job and its ${n} output${n===1?'':'s'}? The files are removed from your library.`:'Delete this job from your history?'))$('#job-dialog').close();}),
    button('Close',null,'',()=>$('#job-dialog').close()));
}
$('#close-job').onclick=()=>$('#job-dialog').close();
let galleryJobSignature='';
// Errors that can mean ComfyUI has lost the GPU (SPARK reloaded its services and Docker took the container's access away).
const GPU_ERROR=/CUDA error|CUBLAS|CUDNN|unable to find an engine|NVML|No CUDA GPUs/i;
const LOST_GPU='ComfyUI on SPARK has lost access to the GPU, which is why this failed. It happens after SPARK reloads its system services. Restarting ComfyUI fixes it; nothing else on SPARK is touched.';
const restartAction={label:'Restart ComfyUI ↻',title:'Restart ComfyUI on SPARK (about a minute). Not allowed while a job is rendering; queued jobs wait',onClick:()=>restartComfy()};
// The GPU check for a failed job, run once per job while the page is open (GET /api/connection/gpu).
const gpuChecks=new Map();
function checkGpu(j){
  if(!gpuChecks.has(j.id))gpuChecks.set(j.id,api('/connection/gpu').catch(e=>({state:'unknown',detail:e.message})));
  return gpuChecks.get(j.id);
}
// Each job's last seen state, so a job that fails while the page is open is announced instead of silently vanishing.
let jobStates=null;
async function refreshJobs(){
  const jobs=(await api('/jobs')).items;
  checkEditing(jobs);
  const sig=JSON.stringify(jobs.map(j=>[j.id,j.state,j.outputs,j.error,j.progress,j.queue_first]));
  if(sig===lastSignature)return;
  lastSignature=sig;
  const failed=jobStates?jobs.filter(j=>j.state==='failed'&&jobStates[j.id]&&jobStates[j.id]!=='failed'):[];
  jobStates=Object.fromEntries(jobs.map(j=>[j.id,j.state]));
  if(failed.length){
    const said=`${failed.length===1?'A job':count(failed.length,'job','jobs')} failed: ${(failed[0].error||'no reason given').split('\n')[0]} Details are in History.`;
    notice(said);
    // A GPU-looking error: say so plainly if ComfyUI has lost the GPU, with the fix one click away.
    const gpu=failed.find(j=>GPU_ERROR.test(j.error||''));
    if(gpu)checkGpu(gpu).then(check=>{if(check.state==='lost')notice(LOST_GPU,restartAction);});
  }
  const gallerySig=JSON.stringify(jobs.map(j=>[j.id,j.outputs,j.state==='failed']));
  const changed=galleryJobSignature!==''&&galleryJobSignature!==gallerySig;
  galleryJobSignature=gallerySig;
  const active=jobs.filter(j=>['queued','submitting','running','collecting','unknown'].includes(j.state));
  const container=$('#history-list');container.replaceChildren();
  if(!jobs.length)container.append(el('p','muted','Your generation history will appear here.'));
  for(const j of jobs){
    const row=el('div','job-row'),status=el('div','badge '+j.state,j.state),body=el('div');
    body.append(el('p','',j.recipe.prompt),el('small','',`${j.recipe.workflow} · seed ${j.recipe.seed} · ${new Date(j.created).toLocaleString()}`),inputThumbs(j.recipe),progressView(j));
    if(j.error)body.append(el('p','error',j.error));
    const actions=el('div'),reuse=el('button','quiet','Reuse settings');reuse.title='Open Generate with this job\'s settings, to run it again or change it';
    reuse.onclick=run(async()=>{endEditing(false);await restoreRecipe(j.recipe);tab('generate');});actions.append(reuse);
    if(j.state==='queued'){const edit=el('button','quiet','Edit settings');edit.title='Change this job\'s settings before it starts. It keeps its place in the queue';edit.onclick=run(()=>editJob(j));actions.append(edit);}
    const front=frontButton(j,active);if(front)actions.append(front);
    if(j.state==='queued'||j.state==='unknown'){
      const b=el('button','quiet',j.state==='queued'?'Cancel queued':'Abandon local job');b.title=j.state==='queued'?'Take this job out of the queue before it starts':'Stop tracking this job here. ComfyUI may still finish it on SPARK';
      b.onclick=run(async()=>{await api(`/jobs/${j.id}/${j.state==='queued'?'cancel':'abandon'}`,'POST');await refreshJobs();});actions.append(b);
    }
    // Work that may still be running on ComfyUI cannot be deleted until it finishes or is abandoned.
    if(!['submitting','running','collecting','unknown'].includes(j.state)){
      const remove=el('button','quiet danger','Delete'),n=j.outputs.length;remove.title='Delete this job from History, with any images or clips it made';
      remove.onclick=run(()=>deleteRecord('/jobs/'+j.id,n?`Delete this job and its ${n} output${n===1?'':'s'}? The files are removed from your library.`:'Delete this job from your history?'));
      actions.append(remove);
    }
    row.append(status,body,actions);container.append(row);
  }
  $('#activity').replaceChildren();
  if(!active.length)$('#activity').textContent='Ready for your next idea.';
  // In the order the jobs will run.
  for(const j of queueOrder(active)){
    const item=el('div','activity-job');item.tabIndex=0;item.setAttribute('role','button');item.setAttribute('aria-label','Show job details: '+j.recipe.prompt);
    item.onclick=()=>openJob(j);
    item.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();item.click();}};
    item.append(el('p','',`${j.state.toUpperCase()} · ${j.recipe.prompt.slice(0,85)}${j.error?' — '+j.error:''}`),inputThumbs(j.recipe),progressView(j));
    const front=frontButton(j,active);if(front)item.append(front);
    $('#activity').append(item);
  }
  $('#footer-status').textContent=active.length?`${active.length} active job(s) · progress updates every 2 seconds`:'Your library stays on this machine.';
  // Newest first, matching the gallery's order.
  activeJobs=active;renderPending();updateBranchLabels();
  // An open job details dialog follows the job until it finishes.
  const shown=$('#job-dialog').open&&jobs.find(j=>j.id===openJobId);
  if(shown)showJob(shown,active);
  if(changed)await refreshGallery();
  if(!$('#branches').hidden)run(showBranches)();
}
// ---- Branches: images are nodes, and clips are the connections between them. ----
// The server derives the graph from recipes; this page lays it out left to right and remembers where nodes sit.
const NODE_W=128,NODE_H=84,COLUMN=250,ROW=124;
// The share of an image's width, at each side, that starts a new connection when dragged instead of moving it.
const SIDE=.25;
let cy=null,branchTree=null,branchOpenId=null,branchSignature='',positionQueue={},positionTimer=null;
// The clip a playing chain is on, kept so a redraw can highlight it again; redrawingTree hides the redraw's own reselection.
let chainPlaying=null,redrawingTree=false,chainTimer=null,branchFocus=[],branchChainToOpen=null;
// Takes: the clips between the same two nodes form one pair, drawn as one connection whose id is its preferred take's.
let branchPairs=new Map(),pairByEdge=new Map(),pairByClip=new Map(),clipById=new Map();
// Selections: the order items were clicked in (Cytoscape does not keep it), and which items a box selected.
// linkingPieces is set while selecting the other pieces of a broken line along with the one clicked.
let selectionOrder=[],boxedIds=new Set(),linkingPieces=false;
// The chain builder, while open: its start node and its steps as clip ids, in order, repeats allowed.
let builder=null;
// Loading and drawing run one at a time, so a poll arriving mid-draw cannot build the graph twice.
let branchWork=Promise.resolve();
function branchTask(fn){branchWork=branchWork.catch(()=>{}).then(fn);return branchWork;}
function showBranches(){return branchTask(()=>branchOpenId?loadTree(branchOpenId).catch(()=>loadTrees()):loadTrees());}
function openInBranches(id,focus=[],chain=null){branchOpenId=id;branchFocus=focus;branchChainToOpen=chain;tab('branches');}
async function loadTrees(){
  if(builder){builder=null;cy?.autounselectify(false);}
  branchOpenId=null;branchTree=null;branchSignature='';
  const {items}=await api('/branches');
  $('#tree-view').hidden=true;$('#tree-picker').hidden=false;$('#empty-branches').hidden=items.length>0;
  $('#tree-grid').replaceChildren(...items.map(t=>{
    const card=el('button','card');card.setAttribute('aria-label','Open tree: '+t.name);
    const frame=el('div','card-image');
    if(t.thumbnail){const img=el('img');img.src=t.thumbnail;img.alt='';img.loading='lazy';frame.append(img);}
    // Clips on their way: those ComfyUI is working on, and those still waiting in the queue.
    const rendering=t.pending-(t.queued||0);
    if(t.pending)frame.append(el('span','play',[rendering?`${rendering} rendering`:'',t.queued?`${t.queued} queued`:''].filter(Boolean).join(' · ')));
    if(t.unseen)frame.append(el('span','new-badge',`${t.unseen} new`));
    const text=el('div','card-text');text.append(el('strong','',t.name),el('span','',`${count(t.clips,'clip','clips')} · ${t.seconds} s of footage`));
    card.append(frame,text,el('small','',`${count(t.nodes,'image','images')} / ${new Date(t.updated).toLocaleDateString()}`));
    card.onclick=()=>{branchOpenId=t.id;run(showBranches)();};
    return card;
  }));
}
async function loadTree(id){
  const tree=await api('/branches/'+encodeURIComponent(id));
  const fresh=branchTree?.id!==tree.id,previous=fresh?null:branchTree;
  branchOpenId=tree.id;branchTree=tree;
  $('#tree-picker').hidden=true;$('#tree-view').hidden=false;
  if(document.activeElement!==$('#tree-name'))$('#tree-name').value=tree.name;
  setPairs(tree);
  // Pieces are parts of takes already counted.
  const finished=tree.clips.filter(c=>!c.pending&&!c.piece).length;
  $('#tree-summary').textContent=`${count(tree.connections,'connection','connections')} · ${count(finished,'clip','clips')} · ${tree.seconds} s of footage`+(tree.pending?` · ${tree.pending} on the way`:'');
  const signature=JSON.stringify([tree.nodes,tree.clips,tree.groups]);
  if(fresh||signature!==branchSignature){branchSignature=signature;await drawTree(tree,fresh);}
  else cy?.resize();
  // Opened to show particular items, such as the clips a joined chain was made from.
  if(branchFocus.length&&cy){
    const focus=branchFocus;branchFocus=[];
    cy.elements().unselect();for(const item of focus)cy.getElementById(pairByClip.get(item)?.id||item).select();
  }
  if(branchChainToOpen&&cy){const chain=branchChainToOpen;branchChainToOpen=null;await openChain(chain.steps,chain.saved);}
  // A chain open in the builder follows the tree: a piece cut meanwhile becomes its take's pieces (refreshBuilder), and
  // a gap fills itself in when a take for that connection arrives.
  else if(builder){const changed=await refreshBuilder(previous);if(changed||builder.gaps.size)renderBuilder();}
}
// Steps of the chain being built whose clips are gone from the tree (a piece a new cut has divided, or a deleted take)
// are read again by the same rule as a saved chain. `previous` is the tree as it was, for those steps' images.
// Returns whether anything changed.
async function refreshBuilder(previous){
  const missing=builder.steps.map((id,i)=>[id,i]).filter(([id])=>id&&!clipById.has(id));
  if(!missing.length||!previous)return false;
  const keyOf=id=>previous.nodes.find(n=>n.id===id)?.label_key;
  const read=await Promise.all(missing.map(([id])=>{
    const old=previous.clips.find(c=>c.id===id);
    return api('/branches/resolve','POST',{tree:branchTree.id,steps:[{clip:id,start_key:old&&keyOf(old.source),end_key:old&&keyOf(old.target)}]});
  }));
  const steps=[],gaps=new Map(),total=builder.steps.length;
  for(const [i,id] of builder.steps.entries()){
    const m=missing.findIndex(([,j])=>j===i);
    if(m<0){if(!id)gaps.set(steps.length,builder.gaps.get(i));steps.push(id);continue;}
    if(read[m].cut){
      // This step cannot be placed (its images left the tree), so the chain ends before it.
      builder.notes.push(`Steps ${i+1} to ${total} were removed: step ${i+1}'s clip was deleted and its images are no longer in this tree.`);
      if(builder.chainId){
        builder.notes.push(`This is now a copy of the steps that remain. Saving it makes a new chain; "${builder.name}" keeps all its steps.`);
        builder.chainId=null;builder.name=`${builder.name} (part)`;builder.saved=false;
      }
      break;
    }
    for(const step of read[m].steps){
      if(!step.clip)gaps.set(steps.length,{source:step.source,target:step.target,piece:step.piece});
      steps.push(step.clip);
    }
    builder.notes.push(...read[m].notes);
  }
  builder.steps=steps;builder.gaps=gaps;
  return true;
}
// Saved positions win. A tree seen for the first time is laid out left to right by dagre; after that a new node
// goes one column right of its start, or one column left of its end for a clip built backwards, and nothing
// already placed moves.
async function placeNodes(tree){
  const known={...tree.positions},placed={};
  const missing=tree.nodes.filter(n=>!known[n.id]);
  if(!missing.length)return known;
  const at=id=>known[id]||placed[id];
  if(!Object.keys(known).length){
    const graph=new dagre.graphlib.Graph({multigraph:true});
    graph.setGraph({rankdir:'LR',nodesep:40,ranksep:COLUMN-NODE_W});graph.setDefaultEdgeLabel(()=>({}));
    for(const n of tree.nodes)graph.setNode(n.id,{width:NODE_W,height:NODE_H});
    for(const c of tree.clips)graph.setEdge(c.source,c.target,{},c.id);
    dagre.layout(graph);
    for(const n of tree.nodes){const {x,y}=graph.node(n.id);placed[n.id]={x,y};}
  }else{
    // A split goes where its frame falls along its take's line, a row below it (above is where the spark's ghosts go).
    for(const n of missing.filter(n=>n.split)){
      const whole=tree.clips.find(c=>c.id===n.split.clip),from=whole&&at(whole.source),to=whole&&at(whole.target);
      if(!from||!to)continue;
      const share=n.split.frame/Math.max(1,n.split.frames-1),x=from.x+(to.x-from.x)*share,y=from.y+(to.y-from.y)*share;
      const taken=Object.values({...known,...placed});
      const free=dy=>!taken.some(p=>Math.abs(p.x-x)<NODE_W&&Math.abs(p.y-(y+dy))<NODE_H+16);
      placed[n.id]={x,y:y+([ROW,2*ROW,-ROW,-2*ROW,3*ROW].find(free)??4*ROW)};
    }
    let waiting=missing.filter(n=>!placed[n.id]);
    while(waiting.length){
      const later=[];
      for(const n of waiting){
        const forward=tree.clips.find(c=>c.target===n.id&&at(c.source));
        const backward=!forward&&tree.clips.find(c=>c.source===n.id&&at(c.target));
        if(!forward&&!backward){later.push(n);continue;}
        const anchor=forward?at(forward.source):at(backward.target);
        placed[n.id]=freeSpot(anchor.x+(forward?COLUMN:-COLUMN),anchor.y,{...known,...placed});
      }
      // Nothing placed connects to what is left: start the first of it on a new row below.
      if(later.length===waiting.length){
        const spots=Object.values({...known,...placed});
        placed[later[0].id]=freeSpot(Math.min(...spots.map(p=>p.x)),Math.max(...spots.map(p=>p.y))+ROW,{...known,...placed});
        later.shift();
      }
      waiting=later;
    }
  }
  // Placeholders for clips still rendering are replaced when they finish, so their spots are not kept.
  const keep=Object.fromEntries(Object.entries(placed).filter(([id])=>!id.startsWith('job:')));
  if(Object.keys(keep).length)await api('/branches/layout','PUT',{positions:keep});
  Object.assign(tree.positions,keep);
  return {...known,...placed};
}
// The nearest free spot in a column, trying alternately below and above.
function freeSpot(x,y,taken){
  const spots=Object.values(taken);
  for(let i=0;;i++){
    const candidate={x,y:y+(i%2?1:-1)*Math.ceil(i/2)*ROW};
    if(!spots.some(p=>Math.abs(p.x-x)<NODE_W&&Math.abs(p.y-candidate.y)<NODE_H+16))return candidate;
  }
}
const SELECTED='#8ec5f0',GENERATING='#b8d68e',IN_CHAIN='#b48ee0';
function branchStyle(){
  const accent=getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
  return [
    {selector:'node',style:{shape:'round-rectangle',width:NODE_W,height:NODE_H,'background-color':'#252922','border-width':2,'border-color':'#3b4235',
      label:'data(label)',color:'#cbd0c3','font-size':10,'text-valign':'bottom','text-margin-y':6,'text-wrap':'ellipsis','text-max-width':NODE_W}},
    {selector:'node[thumb]',style:{'background-image':'data(thumb)','background-fit':'cover'}},
    // Groups: a faint box with its name, or a block with ports; ports are small dots on the border.
    {selector:'node.group-box',style:{shape:'round-rectangle',width:'data(w)',height:'data(h)','background-color':'#1d2119','background-opacity':.18,
      'border-width':2,'border-color':'#6b7360',label:'',events:'no'}},
    {selector:'node.group-box.will-join',style:{'border-color':SELECTED,'border-style':'dashed','background-opacity':.3}},
    {selector:'node.group-block.will-join',style:{'border-color':SELECTED,'border-style':'dashed','border-width':3}},
    {selector:'node.group-box.will-leave',style:{'border-color':'#e0a46a','border-style':'dashed'}},
    // A group's title bar, drawn above images so it can always be grabbed to move the group.
    {selector:'node.group-label',style:{shape:'rectangle',width:'data(w)',height:GROUP_TITLE,'background-color':'#2a2f25','background-opacity':.9,'border-width':0,
      label:'data(label)',color:'#e8e9df','font-size':12,'text-valign':'center','text-halign':'center','text-margin-y':0,'text-max-width':400,'z-index':20}},
    {selector:'node.group-block',style:{width:NODE_W,height:'data(h)','background-color':'#2a2f25','border-color':'#8a9478',
      color:'#e8e9df','font-size':11,'text-valign':'top','text-margin-y':16,'text-wrap':'wrap'}},
    {selector:'node.group-port',style:{shape:'ellipse',width:10,height:10,'background-color':'#cbd0c3','border-width':0,label:'',events:'no','z-index':5}},
    // Thin strips along a box's sides, seen only on hover, dragged to resize it.
    {selector:'node.group-handle',style:{shape:'rectangle',width:'data(w)',height:'data(h)','background-color':SELECTED,'background-opacity':0,'border-width':0,label:''}},
    {selector:'node.group-handle:active',style:{'background-opacity':.35,'overlay-opacity':0}},
    {selector:'node.group-label:active',style:{'overlay-opacity':0}},
    {selector:'node.group-port.labelled.in',style:{label:'data(label)','font-size':9,color:'#a5ad9f','text-halign':'right','text-valign':'center','text-margin-x':6,'text-margin-y':0}},
    {selector:'node.group-port.labelled.out',style:{label:'data(label)','font-size':9,color:'#a5ad9f','text-halign':'left','text-valign':'center','text-margin-x':-6,'text-margin-y':0}},
    {selector:'node.virtual',style:{opacity:.55,'border-style':'dashed'}},
    {selector:'node.pending',style:{'border-style':'dashed','text-valign':'center','text-margin-y':0}},
    {selector:'node.missing',style:{'border-style':'dashed','border-color':'#a5523f','text-valign':'center','text-margin-y':0}},
    // A split image is a saved frame partway through a take, not a clip's end: a dotted muted-blue outline at full
    // brightness (dashed and dimmed is a frame not saved yet; bright blue is selection).
    {selector:'node.split',style:{'border-color':'#5d86ad','border-width':2,'border-style':'dotted'}},
    // Orange and green mean queued and generating here, as on the History tab, so selection is blue.
    {selector:'node:selected',style:{'border-color':SELECTED,'border-width':3,opacity:1}},
    {selector:'edge',style:{'curve-style':'bezier','control-point-step-size':40,width:3,'line-color':'#5b6450','target-arrow-shape':'triangle','target-arrow-color':'#5b6450',
      label:'data(label)','text-wrap':'wrap',color:'#cbd0c3','font-size':10,'text-background-color':'#101210','text-background-opacity':1,'text-background-padding':3}},
    // Dotted muted blue: a trim path piece, a fixed range of one take (the blue of a cut point's outline). Solid lines
    // are true takes. Orange: takes queued. Pulsing: a take generating now, green when nothing is queued after it.
    // Together the orange lines show the whole queue and the pulsing one shows what runs now.
    {selector:'edge.trim',style:{'line-style':'dotted','line-color':'#5d86ad','target-arrow-color':'#5d86ad'}},
    // Several connections between the same two images (both ways, or a take beside a piece): straight, side by side,
    // with endpoints set by placeParallel.
    // Their labels run along the line, outlined rather than boxed, so the lines beside them stay visible.
    {selector:'edge.parallel',style:{'curve-style':'straight','text-rotation':'autorotate','text-background-opacity':0,
      'text-outline-color':'#101210','text-outline-width':2,'font-size':9}},
    // A clip that starts and ends on the same image: a loop over the top of the image.
    {selector:'edge.self',style:{'loop-direction':'0deg','loop-sweep':'-100deg','control-point-step-size':110,'source-endpoint':'50% -25%','target-endpoint':'-50% -25%'}},
    {selector:'edge.rendering',style:{'line-color':GENERATING,'target-arrow-color':GENERATING}},
    {selector:'edge.queued',style:{'line-color':accent,'target-arrow-color':accent}},
    // A take nobody has played yet: its label is bright and starts with "new".
    {selector:'edge.unseen',style:{color:'#f4f1e8','font-weight':'bold'}},
    // In the chain builder, the connections already in the chain (violet), then those that can be added next (blue),
    // which win where a connection is both.
    {selector:'edge.in-chain',style:{'line-color':IN_CHAIN,'target-arrow-color':IN_CHAIN,width:4,'line-opacity':1}},
    {selector:'edge.next-step',style:{'line-color':SELECTED,'target-arrow-color':SELECTED,width:5,'line-opacity':1}},
    {selector:'edge:selected',style:{'line-color':SELECTED,'target-arrow-color':SELECTED,width:4}},
    {selector:'edge.playing',style:{'line-color':'#f4f1e8','target-arrow-color':'#f4f1e8',width:6}},
    // A collapsed group whose inside step is playing.
    {selector:'node.group-block.playing',style:{'border-color':'#f4f1e8','border-width':3}},
    // Dragging a new connection off an image's side: the line follows the pointer, and every side it can be
    // dropped on is lit, the one under the pointer brightest.
    {selector:'node.drop-zone',style:{shape:'rectangle',width:NODE_W*SIDE,height:NODE_H,'background-color':SELECTED,'background-opacity':.3,
      'border-width':0,label:'',events:'no','z-index':10}},
    {selector:'node.drop-zone.hover',style:{'background-opacity':.7}},
    {selector:'node.side-hover',style:{shape:'rectangle',width:NODE_W*SIDE,height:NODE_H,'background-color':SELECTED,'background-opacity':.18,
      'border-width':0,label:'',events:'no','z-index':10}},
    {selector:'node.extend-ghost',style:{'background-color':'#252922','background-opacity':.4,'border-style':'dashed','border-width':2,
      'border-color':SELECTED,color:SELECTED,'text-valign':'center','text-margin-y':0,'font-size':11,opacity:.75,events:'no'}},
    {selector:'node.extend-ghost.hover',style:{'background-color':SELECTED,'background-opacity':.3,opacity:1}},
    {selector:'node.drag-end',style:{width:1,height:1,opacity:0,label:'',events:'no'}},
    {selector:'edge.drag-line',style:{'curve-style':'straight','line-style':'dashed','line-color':SELECTED,'target-arrow-color':SELECTED,
      label:'',events:'no','z-index':11}},
    {selector:'edge.drag-line.from-right',style:{'source-endpoint':'50% 0%'}},
    {selector:'edge.drag-line.from-left',style:{'target-endpoint':'-50% 0%'}},
    // The spark: where the playhead is in the clip playing, riding its connection. Drawn above everything; the
    // pointer is matched to it by distance (startSparkDrag), so it lets clicks through to the line under it.
    {selector:'node.spark',style:{shape:'ellipse',width:12,height:12,'background-color':'#ffd27a','border-width':2,'border-color':'#fff6dc',
      'underlay-color':'#ffd27a','underlay-padding':6,'underlay-opacity':.3,'underlay-shape':'ellipse',label:'',events:'no','z-index':30}},
    // Dragging from the spark: both sides of every image can be dropped on.
    {selector:'node.drop-zone.both',style:{'background-opacity':.22}},
    {selector:'node.drop-zone.both.hover',style:{'background-opacity':.7}},
  ];
}
// Rendering connections pulse like a headlamp: a quick fade up, then a slower fade down. A system asking for reduced
// motion gets a steady line; the label still says how far the take has got.
const calmMotion=matchMedia('(prefers-reduced-motion: reduce)');
const PULSE_UP=300,PULSE_DOWN=900,PULSE_LOW=.2;
let pulsing=null;
setInterval(()=>{
  if(!cy||$('#branches').hidden)return;
  const edges=cy.edges('.rendering');
  // A connection that stopped rendering loses the opacity the pulse gave it.
  pulsing?.difference(edges).removeStyle('line-opacity');pulsing=edges;
  if(calmMotion.matches){edges.removeStyle('line-opacity');return;}
  const t=performance.now()%(PULSE_UP+PULSE_DOWN);
  const level=t<PULSE_UP?Math.sin(t/PULSE_UP*Math.PI/2):(1+Math.cos((t-PULSE_UP)/PULSE_DOWN*Math.PI))/2;
  edges.style('line-opacity',PULSE_LOW+(1-PULSE_LOW)*level);
},40);
// How far a connection's running take has got, such as "sampling video 6/8", from the live job list.
function renderingWords(p){
  const clip=p.pending.find(c=>c.state!=='queued'),job=clip&&activeJobs.find(j=>j.id===clip.job_id);
  // "Sampling video 6/8" becomes "sampling 6/8": the connection is already a clip, and its label has little room.
  const words=(job?progressWords(job):'Rendering').replace(/ (video|image)\b/i,'');
  return words[0].toLowerCase()+words.slice(1);
}
// Connection labels change with progress and as takes are viewed, without redrawing the graph.
function updateBranchLabels(){
  if(!cy)return;
  for(const p of branchPairs.values()){
    const edges=pairEdges(p.id);if(!edges.length)continue;
    // A line shared by several connections (an outside image joined to several members) has no label of its own.
    edges.not('.outer').data('label',pairCaption(p));edges.toggleClass('unseen',p.takes.some(c=>!c.seen));
  }
}
// The text under a node: its label, and its state when it has no picture.
function nodeCaption(n){
  const take=n.split&&clipById.get(n.split.clip);
  const state=n.split?`✂ ${take?`take ${take.take} · `:''}frame ${n.split.frame}`:{pending:'Rendering…',missing:'Deleted image'}[n.kind]||(n.available?'':'No saved frame');
  return [n.label||n.default_label,state].filter(Boolean).join(' · ');
}
// ---- Takes: every true take between the same two nodes is one pair, drawn as one solid connection however many there
// are. A trim path piece (a fixed range of one take) is a pair of its own, drawn dotted, so two images can have both.
// Solid pairs are keyed "source>target"; trim pairs "trim:<take>:source>target", which is also their graph id. ----
function setPairs(tree){
  branchPairs=new Map();
  for(const c of tree.clips){
    const key=c.piece?`trim:${c.piece.clip}:${c.source}>${c.target}`:c.source+'>'+c.target;
    if(!branchPairs.has(key))branchPairs.set(key,{key,source:c.source,target:c.target,takes:[],pending:[],labelMode:'stats',label:'',trim:c.piece?.clip||null});
    const pair=branchPairs.get(key);
    (c.pending?pair.pending:pair.takes).push(c);
    pair.labelMode=c.pair_label_mode||'stats';pair.label=c.pair_label||'';
  }
  pairByEdge=new Map();pairByClip=new Map();clipById=new Map(tree.clips.filter(c=>!c.pending).map(c=>[c.id,c]));
  for(const [key,pair] of branchPairs){
    pair.takes.sort((a,b)=>a.take-b.take);
    pair.preferred=pair.takes.find(c=>c.preferred)||pair.takes[0]||null;
    // The connection's graph id is its pair, not a take, so it stays the same when the preferred take changes.
    pair.id=pair.trim?key:'pair:'+key;
    pair.rendering=pair.pending.filter(c=>c.state!=='queued').length;
    pair.queued=pair.pending.length-pair.rendering;
    pairByEdge.set(pair.id,pair);
    for(const c of [...pair.takes,...pair.pending])pairByClip.set(c.id,pair);
  }
  setLanes();
}
// Where each line runs among the connections between the same two images (up to four: a true take and a trim piece
// each way). `lane` is how far a line is drawn to the left of its own direction of travel, in pixels: lines both ways
// sit either side of the middle, and lines one way are spread across it. A lone line has no lane.
const LANE_GAP=12;
function setLanes(){
  const between=new Map();
  for(const p of branchPairs.values()){
    p.lane=null;
    if(p.source===p.target)continue;
    const key=[p.source,p.target].sort().join('|');
    if(!between.has(key))between.set(key,[]);
    between.get(key).push(p);
  }
  for(const pairs of between.values()){
    if(pairs.length<2)continue;
    const ways=new Map();
    for(const p of pairs){if(!ways.has(p.source))ways.set(p.source,[]);ways.get(p.source).push(p);}
    for(const way of ways.values()){
      // The true take nearest the middle, then the trim piece.
      way.sort((a,b)=>!!a.trim-!!b.trim);
      way.forEach((p,i)=>{p.lane=ways.size>1?LANE_GAP*(1+2*i):LANE_GAP*(2*i-(way.length-1));});
    }
  }
}
// The stats label: the preferred take's length and its number among the takes, then, on a second line, what is
// still on the way. A custom label replaces the first line.
function pairCaption(p){
  const fresh=p.takes.filter(c=>!c.seen).length,isNew=fresh>1?`${fresh} new`:fresh?'new':'';
  const parts=isNew?[isNew]:[],coming=[];
  // A trim piece's line is short and often beside a true take's: its length only (which take and frames are in its panel).
  if(p.trim&&p.preferred)parts.push(`${p.preferred.seconds} s`);
  else if(p.labelMode==='custom'&&p.label)parts.push(p.label);
  else if(p.preferred)parts.push(`${p.preferred.seconds} s`+(p.takes.length>1?` · take ${p.preferred.take} · ${p.takes.length} takes`:''));
  if(p.rendering)coming.push(renderingWords(p));
  if(p.queued)coming.push(p.preferred||p.rendering?`+${p.queued} queued`:p.queued>1?`${p.queued} queued`:'queued');
  return [parts.join(' · '),coming.join(' · ')].filter(Boolean).join('\n');
}
function pairName(p){return `${nodeName(p.source)} → ${nodeName(p.target)}`;}
// The connection a line on the graph stands for: its own, or, for a piece of a line broken through a group's port,
// the connection it is part of.
function pairOfEdge(id){return pairByEdge.get(id)||pairByEdge.get(cy?.getElementById(id).data('pair'));}
// A connection's kind and state classes (a trim piece, rendering, queued, a take not played yet), and with its shape
// (a loop on one image, or one of several connections between two images) for its own line. Pieces drawn through a
// group's ports take the kind and state only.
function pairStateClasses(p){
  return [p.trim?'trim':'',p.rendering?'rendering':'',p.takes.some(c=>!c.seen)?'unseen':'',p.queued?'queued':''].join(' ').trim();
}
function pairClasses(p){
  return [pairStateClasses(p),p.source===p.target?'self':p.lane!==null?'parallel':''].join(' ').trim();
}
// Connections sharing two images are straight parallel lines, each shifted `lane` pixels to the left of its own direction
// of travel (setLanes), so lines both ways sit side by side with the left-to-right (forward) one on top. Cytoscape draws
// them through explicit endpoints on the node borders, worked out here and again whenever a node moves.
function placeParallel(edge){
  const s=edge.source().position(),t=edge.target().position(),lane=edge.data('lane')||0;
  const length=Math.hypot(t.x-s.x,t.y-s.y);
  if(length<1)return;
  const ux=(t.x-s.x)/length,uy=(t.y-s.y)/length,ox=uy*lane,oy=-ux*lane;
  // From the shifted point inside a node, travelling along (dx, dy): where the line leaves the node's rectangle.
  const exit=(dx,dy)=>{
    const across=dx?((dx>0?NODE_W:-NODE_W)/2-ox)/dx:Infinity,down=dy?((dy>0?NODE_H:-NODE_H)/2-oy)/dy:Infinity;
    const k=Math.min(across,down);return `${ox+dx*k}px ${oy+dy*k}px`;
  };
  edge.style({'source-endpoint':exit(ux,uy),'target-endpoint':exit(-ux,-uy)});
}
async function drawTree(tree,fit){
  if(connectDrag)endConnectDrag();
  if(sparkDrag)endSparkDrag();
  groupDrag=null;
  const positions=await placeNodes(tree);
  // Groups: members of a collapsed group are not drawn, a block with ports stands in, and other images shift to close
  // the space (groupLayout). Everything else is drawn where it was saved.
  // A group made before boxes were saved, or after Tidy layout, gets a box fitted around its members, kept from then on.
  for(const g of tree.groups||[])if(!g.box){g.box=fittedBox(g.members,positions);if(g.box)api('/branches/groups/'+g.id,'PUT',{box:g.box}).catch(()=>{});}
  const layout=groupLayout(tree,positions);
  // Images an expanded box pushed out of its way are saved where they now are.
  for(const [id,p] of Object.entries(layout.moved)){positionQueue[id]=branchTree.positions[id]={...p};}
  if(Object.keys(layout.moved).length)run(savePositions)();
  const at=id=>positions[id];
  const elements=[
    ...layout.elements,
    ...tree.nodes.filter(n=>!layout.hidden.has(n.id)).map(n=>({group:'nodes',classes:n.kind+(n.split?' split':''),position:at(n.id),
      data:{id:n.id,label:nodeCaption(n),...(n.thumbnail?{thumb:n.thumbnail}:{})}})),
    ...[...branchPairs.values()].filter(p=>!layout.hiddenPairs.has(p.id)).map(p=>({group:'edges',classes:pairClasses(p),
      data:{id:p.id,source:p.source,target:p.target,label:pairCaption(p),lane:p.lane}})),
    ...layout.edges,
  ];
  if(!cy){
    cy=cytoscape({container:$('#branch-graph'),elements,layout:{name:'preset'},style:branchStyle(),boxSelectionEnabled:true,maxZoom:3,minZoom:.1});
    // Cytoscape remembers where the graph sits on screen and rechecks only on scrolls and on the graph's own resizes.
    // A message appearing above the graph moves it without either, and clicks would then land off target.
    new ResizeObserver(()=>cy.resize()).observe($('main'));
    // While the chain builder is open, clicking a connection adds it as the next step instead of opening its panel.
    cy.on('tap','node',e=>{
      if(builder)return;
      const group=e.target.data('group');
      if(group)showGroup(branchTree.groups.find(g=>g.id===group));else showBranchNode(branchTree.nodes.find(n=>n.id===e.target.id()));
    });
    // Double-clicking a group's block or its name toggles collapsed and expanded.
    cy.on('dbltap','node',e=>{
      const group=e.target.data('group');if(!group)return;
      // In the chain builder a double-click opens a collapsed block for building only; nothing saved changes.
      if(builder){const g=branchTree.groups.find(x=>x.id===group);if(g&&groupCollapsed(g))openForBuilder([g.id]);return;}
      run(toggleGroup)(group);
    });
    // Dragging an image over a group's box says whether dropping it there joins or leaves the group.
    cy.on('grab','node',e=>{if(e.target.data('group'))startGroupDrag(e.target);});
    cy.on('drag','node',e=>{if(groupDrag?.handle===e.target.id())moveGroupDrag(e.target);else if(!groupDrag)showGroupDrop(e.target);});
    // Released: a group drag that moved is saved; one that did not (a click or double-click) is simply dropped.
    cy.on('free','node',e=>{if(groupDrag?.handle===e.target.id()){if(groupDrag.moved)run(endGroupDrag)();else groupDrag=null;}});
    cy.on('tap','edge',e=>{if(sparkPressed)return;const pair=pairByEdge.get(e.target.id())||pairByEdge.get(e.target.data('pair'));if(builder)addBuilderStep(pair,e.target);else showBranchPair(pair);});
    cy.on('tap',e=>{if(e.target===cy&&!builder&&!sparkPressed)clearBranchPanel();});
    // Dragging off an image's side makes a new connection (see startConnectDrag).
    // Pressing the spark comes first: it pauses the clip and can be dragged to build from that frame.
    $('#branch-graph').addEventListener('mousedown',e=>{if(!startSparkDrag(e))startConnectDrag(e);},true);
    $('#branch-graph').addEventListener('mousemove',e=>{if(!connectDrag&&!sparkDrag&&overSpark(e))$('#branch-graph').style.cursor='grab';});
    cy.on('tapdrag',e=>{if(connectDrag)moveConnectDrag(e.position);else if(sparkDrag)moveSparkDrag(e.position);});
    cy.on('tapend',e=>{if(connectDrag)run(dropConnectDrag)(e.position);else if(sparkDrag)run(dropSparkDrag)();});
    cy.on('mousemove','node',e=>{
      // A group's name tag moves it and its sides resize it.
      const handle=e.target.data('side'),tag=e.target.hasClass('group-label');
      if(handle||tag){$('#branch-graph').style.cursor=tag?'move':handle==='left'||handle==='right'?'ew-resize':'ns-resize';return;}
      const side=!builder&&!connectDrag&&canConnect(branchNode(e.target.id()))?sideAt(e.target,e.position):null;
      $('#branch-graph').style.cursor=side?'crosshair':'';
      showSideHover(side&&e.target,side);
    });
    cy.on('mouseout','node',()=>{if(!connectDrag){$('#branch-graph').style.cursor='';showSideHover(null);}});
    cy.on('select',e=>{if(redrawingTree)return;const id=e.target.id();selectionOrder=[...selectionOrder.filter(i=>i!==id),id];});
    cy.on('unselect',e=>{if(redrawingTree)return;const id=e.target.id();selectionOrder=selectionOrder.filter(i=>i!==id);boxedIds.delete(id);});
    cy.on('boxselect',e=>boxedIds.add(e.target.id()));
    // Clicking any piece of a line broken through a group's port selects (or unselects) all of it.
    cy.on('select unselect','edge',e=>{
      if(redrawingTree||linkingPieces)return;
      const pair=pairOfEdge(e.target.id());if(!pair)return;
      linkingPieces=true;
      try{const pieces=pairEdges(pair.id);e.type==='select'?pieces.select():pieces.unselect();}finally{linkingPieces=false;}
    });
    // Selecting several items offers them as a chain. Runs after the tap handlers, so it wins over a single item's panel.
    cy.on('select unselect',()=>{if(redrawingTree||builder)return;clearTimeout(chainTimer);chainTimer=setTimeout(showChainSelection,0);});
    // Dropped nodes keep their place; a dragged selection saves in one request.
    cy.on('position','node',e=>e.target.connectedEdges('.parallel').forEach(placeParallel));
    cy.on('dragfree','node',e=>{
      const id=e.target.id();if(id.startsWith('job:'))return;
      if(e.target.data('group'))return;
      positionQueue[id]={...e.target.position()};branchTree.positions[id]=positionQueue[id];
      clearTimeout(positionTimer);positionTimer=setTimeout(run(savePositions),250);
      run(dropIntoGroups)(e.target);
    });
  }else{
    const viewport={zoom:cy.zoom(),pan:{...cy.pan()}},chosen=cy.$(':selected').map(e=>e.id());
    redrawingTree=true;
    try{
      cy.resize();cy.elements().remove();cy.add(elements);
      for(const id of chosen)cy.getElementById(id).select();
    }finally{redrawingTree=false;}
    if(chainPlaying)pairEdges(chainPlaying).union(cy.collection(sparkPath(chainPlaying))).addClass('playing');
    if(builder)markBuilder();
    if(!fit)cy.viewport(viewport);
  }
  cy.edges('.parallel').forEach(placeParallel);
  if(fit){clearBranchPanel();cy.fit(undefined,40);}
}
const BRANCH_HINT='Click an image or a connection. Drag off an image\'s right or left edge to make a new clip after or before it: drop on an image to connect the two, on the ghost Extend image to extend, or on empty space to cancel. For a chain, shift-click connections in order, click two images, or shift-drag a box; Build chain does anything else. Drag the middle of an image to move it, scroll to zoom, F to fit.';
function clearBranchPanel(){
  stopBranchVideo();
  $('#branch-preview').replaceChildren(el('p','muted',BRANCH_HINT));
  $('#branch-info').replaceChildren();$('#branch-actions').replaceChildren();
  if(!branchTree)return;
  const chains=branchTree.chains||[];
  if(!chains.length){
    $('#branch-info').append(el('span','eyebrow','SAVED CHAINS'),
      el('p','muted','None yet. Build a chain (Build chain… on an image or a connection), name it and press Save chain; it is listed here.'));
    return;
  }
  const list=el('div','take-list');
  for(const chain of chains){
    // As it plays now: a piece cut since it was saved counts as its pieces, and a step that cannot play as missing.
    const now=chain.resolved.steps,missing=now.filter(s=>!s.clip).length+(chain.resolved.cut?1:0);
    const seconds=Math.round(now.reduce((sum,s)=>sum+(clipById.get(s.clip)?.seconds||0),0)*10)/10;
    const row=el('div','take-row');
    const load=el('button','take-play',[chain.name,count(now.length,'step','steps'),missing?`${missing} missing`:`${seconds} s`].join(' · '));
    load.type='button';load.title='Open in the chain builder';load.onclick=run(()=>openChain(chain.steps,chain));
    const remove=el('button','take-icon','🗑');remove.type='button';remove.title='Delete this saved chain';
    remove.setAttribute('aria-label',`Delete saved chain ${chain.name}`);
    remove.onclick=run(async()=>{
      if(!confirm(`Delete the saved chain "${chain.name}"? Its clips are kept.`))return;
      await api('/branches/chains/'+chain.id,'DELETE');
      branchTree.chains=branchTree.chains.filter(c=>c.id!==chain.id);clearBranchPanel();
    });
    row.append(load,remove);list.append(row);
  }
  $('#branch-info').append(el('span','eyebrow',`SAVED CHAINS · ${chains.length}`),list);
}
function stopVideos(container){container.querySelectorAll('video').forEach(v=>{v.onended=null;v.pause();ranges.delete(v);});}
// A piece of a take plays only its frame range of the take's file: it starts on its first frame, and atEnd runs as it
// reaches its last. Checked on every frame the browser shows (requestVideoFrameCallback), so the end lands on its frame.
const ranges=new WeakMap();
function followRange(video,clip,atEnd){
  const p=clip.piece;
  if(!p){ranges.delete(video);return;}
  ranges.set(video,p);
  // Half a frame: aiming at the middle of a frame shows that frame, where its exact start can round to the one before.
  const half=(p.end-p.start)/(p.end_frame-p.start_frame)/2;
  video.addEventListener('loadedmetadata',()=>{if(ranges.get(video)===p)video.currentTime=p.start+half;},{once:true});
  const check=()=>{
    if(ranges.get(video)!==p||!video.isConnected)return;
    if(!video.paused&&video.currentTime>=p.end-half)atEnd();
    else if(video.currentTime<p.start-half)video.currentTime=p.start+half;
    // Paused (stepping, or dragging the seek bar), the piece stays on its own frames.
    else if(video.paused&&video.currentTime>=p.end)video.currentTime=p.end-half;
    watch();
  };
  const watch=()=>video.requestVideoFrameCallback?video.requestVideoFrameCallback(check):setTimeout(check,30);
  watch();
}
function stopBranchVideo(){
  stopVideos($('#branch-preview'));frameClip=null;sparkClip=null;
  cy?.elements('.playing').removeClass('playing');chainPlaying=null;
}
function playOne(container,clip){
  stopVideos(container);markSeen([clip]);
  const video=withSound(el('video'));video.controls=true;video.loop=true;video.playsInline=true;video.poster=clip.thumbnail;video.src=clip.file;
  // A piece loops over its own range.
  if(clip.piece){video.loop=false;followRange(video,clip,()=>{video.currentTime=clip.piece.start;video.play().catch(()=>{});});}
  container.replaceChildren(video);video.play().catch(()=>{});
  return video;
}
function toggleFullscreen(element){
  if(document.fullscreenElement)document.exitFullscreen().catch(()=>{});
  else element.requestFullscreen().catch(()=>{});
}
// Plays clips back to back and loops. Two players take turns: while one plays, the other loads the next clip,
// so each join waits as little as possible. caption(i, pass) gets the pass number, so a loop can say it has looped.
function playClips(container,clips,{captionEl,caption,onShow,from=0}){
  stopVideos(container);
  // Full screen is the whole player area, not one video: the browser leaves full screen when the video it was given
  // is hidden, which happens at every join. So the videos' own full-screen button is replaced with one for the area.
  const players=[0,1].map(()=>{
    const v=withSound(el('video'));v.controls=true;v.playsInline=true;v.preload='auto';v.hidden=true;
    v.controlsList.add('nofullscreen');
    v.addEventListener('dblclick',e=>{e.preventDefault();toggleFullscreen(container);});
    return v;
  });
  const full=el('button','fullscreen-toggle','⛶');full.type='button';
  full.title='Full screen, staying full screen from clip to clip (double-clicking the video does the same; Esc leaves)';
  full.setAttribute('aria-label','Full screen');full.onclick=()=>toggleFullscreen(container);
  container.replaceChildren(...players,full);
  let active=0,index=from,pass=1;
  const load=(player,i)=>{player.poster=clips[i].thumbnail;player.src=clips[i].file;followRange(player,clips[i],()=>advance(player));};
  const show=()=>{
    const current=players[active],other=players[1-active];
    other.pause();other.hidden=true;current.hidden=false;
    markSeen([clips[index]]);withSound(current).play().catch(()=>{});
    load(other,(index+1)%clips.length);
    captionEl.textContent=caption(index,pass);
    onShow?.(clips[index],index);
  };
  // The next clip starts when this one ends, or when a piece reaches the end of its range.
  const advance=player=>{
    if(player!==players[active])return;
    player.pause();
    active=1-active;index=(index+1)%clips.length;if(index===0)pass++;show();
  };
  for(const player of players)player.onended=()=>advance(player);
  load(players[0],from);show();
}
function highlightPlaying(clip){
  sparkClip=clip;
  const edge=pairByClip.get(clip.id)?.id||clip.id,lines=pairEdges(edge).union(cy.collection(sparkPath(edge)));
  cy.elements('.playing').removeClass('playing');lines.addClass('playing');chainPlaying=edge;
  // Not drawn (inside a collapsed group): its block lights up instead.
  if(lines.empty()){const g=collapsedGroupOf(clip.source)||collapsedGroupOf(clip.target);if(g)cy.getElementById('gblock:'+g.id).addClass('playing');}
}
// ---- Chains: clips that each start where the previous one ended, played back to back. ----
// Quick chains from a selection. A box runs forward from its leftmost image to its rightmost; two clicked images run
// from the first clicked to the second; clicked connections run in click order. Anything a selection cannot say,
// such as visiting an image twice, is what the chain builder is for.
function chainFromSelection(tree,ids,reversed=false){
  const order=selectionOrder.filter(id=>ids.includes(id)).concat(ids.filter(id=>!selectionOrder.includes(id)));
  // Each connection once, in the order it was first selected (a broken line's pieces are one connection).
  const pairs=[...new Set(order.map(pairOfEdge).filter(Boolean))];
  const nodes=order.map(id=>tree.nodes.find(n=>n.id===id)).filter(Boolean);
  if(pairs.some(p=>!p.preferred))return {error:'A selected connection has no finished take yet.'};
  if(ids.some(id=>boxedIds.has(id))&&nodes.length>=2){
    const at=n=>cy.getElementById(n.id).position();
    const sorted=[...nodes].sort((a,b)=>at(a).x-at(b).x||at(a).y-at(b).y);
    const route=routeBetween(sorted[0].id,sorted.at(-1).id,pairs.length?pairs.map(p=>p.preferred):undefined);
    return route?{clips:route}:{error:'No route runs forward from the leftmost selected image to the rightmost along the selected connections.'};
  }
  if(pairs.length){
    const clips=pairs.map(p=>p.preferred);
    // In click order when that joins up; otherwise in the one order they can join in, if there is one.
    if(clips.every((c,i)=>i===0||clips[i-1].target===c.source))return {clips};
    return orderClips(clips);
  }
  if(nodes.length===2){
    const [first,second]=reversed?[nodes[1],nodes[0]]:nodes;
    const route=routeBetween(first.id,second.id),reversible=!!routeBetween(second.id,first.id);
    return route?{clips:route,reversible}:{error:`No finished clips lead from ${nodeName(first.id)} to ${nodeName(second.id)}.`,reversible};
  }
  return {error:'To play a chain, click connections that follow on from each other, click two images, or drag a box over part of the tree. For anything else, use Build chain.'};
}
// The single order the clips can be played in so each starts where the previous one ended, if there is one.
function orderClips(clips){
  const broken={error:'The selected connections do not join end to start. Click them in order, or use Build chain.'};
  const from=new Map();
  for(const c of clips){
    if(from.has(c.source))return {error:'The selected connections split into more than one path from one image. Click them in order, or use Build chain.'};
    from.set(c.source,c);
  }
  const targets=new Set(clips.map(c=>c.target)),starts=clips.filter(c=>!targets.has(c.source));
  if(starts.length!==1)return broken;
  let clip=starts[0];
  const order=[];
  while(clip&&!order.includes(clip)){order.push(clip);clip=from.get(clip.target);}
  return order.length===clips.length?{clips:order}:broken;
}
// The shortest route from one node to another through the given steps (by default every connection's preferred
// take), or null. Equally short routes are settled by taking the older clips first.
function routeBetween(start,end,steps=[...branchPairs.values()].filter(p=>p.preferred).map(p=>p.preferred)){
  if(start===end)return null;
  const ordered=[...steps].sort((a,b)=>a.created.localeCompare(b.created));
  const via=new Map(),seen=new Set([start]),queue=[start];
  while(queue.length){
    const node=queue.shift();
    for(const c of ordered.filter(c=>c.source===node)){
      if(seen.has(c.target))continue;
      seen.add(c.target);via.set(c.target,c);queue.push(c.target);
    }
  }
  if(!seen.has(end))return null;
  const order=[];
  for(let node=end;node!==start;node=via.get(node).source)order.unshift(via.get(node));
  return order;
}
function nodeName(id){
  const n=branchTree?.nodes.find(n=>n.id===id);
  return n?.label||n?.default_label||'image';
}
function showChainSelection(){
  if(!cy||!branchTree||builder)return;
  const ids=cy.$(':selected').map(e=>e.id());
  // A broken line's pieces are one connection.
  if(new Set(ids.map(id=>pairOfEdge(id)?.id||id)).size<2)return;
  renderChainSelection(ids,false);
}
function renderChainSelection(ids,reversed){
  stopBranchVideo();
  const chain=chainFromSelection(branchTree,ids,reversed);
  const reverse=chain.reversible?[actionButton('⇄ Reverse',()=>renderChainSelection(ids,!reversed),'Run the chain the other way, from the second image clicked to the first')]:[];
  $('#branch-actions').replaceChildren(...reverse);
  if(chain.error){
    $('#branch-preview').replaceChildren(el('p','muted',chain.error));
    $('#branch-info').replaceChildren(el('span','eyebrow',`${ids.length} SELECTED`));
    return;
  }
  // The steps start on each connection's preferred take; a step with several takes can be swapped for this chain only.
  const chosen=[...chain.clips];
  const poster=el('img');poster.src=chosen[0].thumbnail;poster.alt=chosen[0].prompt;
  $('#branch-preview').replaceChildren(poster);
  let heading=chainHeading(chosen),column,saveRow;
  const caption=el('p','take-caption'),saving={chainId:null,name:'',saved:false};
  const drawSave=()=>{const next=saveChainRow(saving,chosen,true,drawSave);saveRow?.replaceWith(next);saveRow=next;};
  // Choosing a take redraws the heading and the column, since the length can change, and the chain needs saving again.
  const draw=()=>{
    const nextHeading=chainHeading(chosen);
    const nextColumn=chainColumn(chosen[0].source,chosen,{onTake:(i,id)=>{stopBranchVideo();caption.textContent='';chosen[i]=clipById.get(id);saving.saved=false;draw();drawSave();},
      onPick:i=>{stopBranchVideo();play(i);}});
    heading.replaceWith(nextHeading);heading=nextHeading;
    if(column)column.replaceWith(nextColumn);column=nextColumn;
  };
  $('#branch-info').replaceChildren(heading,caption,el('p','muted','Plays the clips back to back. Each join may hitch slightly in the browser.'));
  draw();$('#branch-info').append(column);
  const play=(from=0)=>playClips($('#branch-preview'),chosen,{captionEl:caption,from,
    caption:i=>`Clip ${i+1} of ${chosen.length} · ${nodeName(chosen[i].source)} → ${nodeName(chosen[i].target)}`,
    onShow:(clip,i)=>{highlightPlaying(clip);markStepPlaying(i);}});
  const grid=el('div','branch-grid');
  grid.append(actionButton('▶ Play chain',()=>{stopBranchVideo();play();},'Play the clips in the chain back to back. The browser may hitch slightly at each join; Export chain joins them seamlessly'),exportChainButton(chosen),...reverse,
    actionButton('Build chain…',()=>startBuilder(chosen[0].source,chosen),'Change to picking connections one at a time to build a chain: any direction, loops and repeats, with a take for each step'));
  drawSave();
  $('#branch-actions').replaceChildren(saveRow,grid);
}
// ---- Chain builder: a chain made one step at a time, in any direction, with loops and repeats. ----
function quietUnselect(){redrawingTree=true;try{cy.elements().unselect();}finally{redrawingTree=false;}selectionOrder=[];boxedIds.clear();}
// builder.steps holds a clip id per step, or null for a step of an opened chain that has no take left; builder.gaps
// says which two images such a step joins. chainId and name are set once the chain is saved, or when it was opened
// from the saved list.
function startBuilder(start,steps=[]){beginBuilder({start,steps:steps.map(c=>c.id),gaps:new Map(),notes:[],chainId:null,name:''});}
function beginBuilder(state){
  stopBranchVideo();quietUnselect();
  // Clicks build the chain, so they select nothing while the builder is open.
  cy.autounselectify(true);
  builder={...state,opened:new Set()};
  // Collapsed groups holding steps of the chain open, so its whole path shows; the rest stay as they are.
  const ends=builder.steps.flatMap((id,i)=>{const c=id&&clipById.get(id),gap=builder.gaps.get(i);return c?[c.source,c.target]:gap?[gap.source,gap.target]:[];});
  openForBuilder([...new Set(ends.map(collapsedGroupOf).filter(Boolean).map(g=>g.id))]);
  renderBuilder();
}
// Opens saved steps ({clip, start_key, end_key}, and for a piece its take and frames) in the builder, as the server's
// one rule for reading a chain says they play now (branches.resolve_steps): a piece cut since it was saved becomes its
// take's pieces across the same frames; a deleted take is replaced by the preferred take between the same two images,
// or left as a gap; a piece whose take was deleted is always a gap. `saved` is the saved chain, if it is one. When later
// steps cannot be opened at all (their images are now in another tree), the builder holds a copy, so saving never
// overwrites the full saved chain with its surviving start.
async function openChain(steps,saved=null){
  const found=await api('/branches/resolve','POST',{tree:branchTree.id,steps});
  const ids=[],gaps=new Map(),notes=found.notes,cut=found.cut;
  for(const step of found.steps){
    if(!step.clip)gaps.set(ids.length,{source:step.source,target:step.target,piece:step.piece});
    ids.push(step.clip);
  }
  const first=clipById.get(ids[0])?.source||gaps.get(0)?.source;
  if(!first){notice('This chain cannot be opened: its first clip was deleted and its images are no longer in this tree.');return;}
  if(cut&&saved){
    notes.push(`This is a copy of the steps that could be opened. Saving it makes a new chain; "${saved.name}" keeps all ${steps.length} steps.`);
    beginBuilder({start:first,steps:ids,gaps,notes,chainId:null,name:`${saved.name} (part)`,saved:false});return;
  }
  // A saved chain opened exactly as it was saved needs no saving.
  beginBuilder({start:first,steps:ids,gaps,notes,chainId:saved?.id||null,name:saved?.name||'',saved:!!saved&&!notes.length&&!gaps.size});
}
// The clip for each step, undefined for a gap.
function builderClips(){return builder.steps.map(id=>id&&clipById.get(id));}
function builderEnd(){
  const last=builder.steps.length-1;
  return last<0?builder.start:clipById.get(builder.steps[last])?.target||builder.gaps.get(last)?.target;
}
function markBuilder(){
  cy?.edges().removeClass('next-step in-chain');
  if(!builder)return;
  for(const id of builder.steps){const pair=id&&pairByClip.get(id);if(pair)pairEdges(pair.id).addClass('in-chain');}
  const end=builderEnd();
  for(const p of branchPairs.values())if(p.preferred&&p.source===end)pairEdges(p.id).addClass('next-step');
}
// `edge` is the line clicked: a stand-in into a collapsed block can stand for several connections.
function addBuilderStep(p,edge=null){
  quietUnselect();
  if(!p?.preferred){builderWarning('That connection has no finished take yet.');return;}
  if(p.source!==builderEnd()){builderWarning('The next step has to start where the chain ends. The connections you can add next are highlighted in blue.');return;}
  const into=collapsedGroupOf(p.target);
  // A line into a collapsed block standing for several connections: open the group so the exact one can be picked.
  if(into&&edge?.hasClass('outer')&&edge.id().startsWith('gedge:')){
    openForBuilder([into.id]);builderWarning(`Opened "${into.name}": this line leads to several images inside it. Click the one to go to.`);return;
  }
  builder.steps.push(p.preferred.id);
  // Going into a collapsed group opens it, so the steps inside can be clicked next.
  if(into)openForBuilder([into.id]);
  builderChanged();
}
// Shown in the builder's panel rather than at the top of the page, so the graph never shifts under the cursor.
function builderWarning(message){const box=$('#branch-info .builder-warning');box.textContent=message;box.hidden=!message;}
function stopBuilder(){
  const opened=builder?.opened.size;
  builder=null;cy?.autounselectify(false);markBuilder();notice('');clearBranchPanel();
  // Groups the builder opened fold back up.
  if(opened)branchTask(()=>drawTree(branchTree,false));
}
function builderChanged(){builder.saved=false;renderBuilder();}
function renderBuilder(){
  stopBranchVideo();
  // A take that has arrived for a gap fills it.
  for(const [i,gap] of builder.gaps){
    if(gap.piece)continue;
    const pair=branchPairs.get(gap.source+'>'+gap.target);
    if(pair?.preferred){builder.steps[i]=pair.preferred.id;builder.gaps.delete(i);builder.saved=false;}
  }
  markBuilder();
  const clips=builderClips(),present=clips.filter(Boolean),complete=clips.length>0&&present.length===clips.length;
  const start=branchTree.nodes.find(n=>n.id===builder.start);
  if(present.length){const poster=el('img');poster.src=present[0].thumbnail;poster.alt='';$('#branch-preview').replaceChildren(poster);}
  else if(start?.image){const img=el('img');img.src=start.image;img.alt='';$('#branch-preview').replaceChildren(img);}
  else $('#branch-preview').replaceChildren();
  const seconds=Math.round(present.reduce((sum,c)=>sum+(c.seconds||0),0)*10)/10;
  const caption=el('p','take-caption');
  const warning=el('p','builder-warning');warning.hidden=true;warning.setAttribute('role','status');
  const title=builder.chainId?builder.name.toUpperCase():'BUILDING A CHAIN';
  $('#branch-info').replaceChildren(el('span','eyebrow',`${title} · ${count(clips.length,'STEP','STEPS')} · ${seconds} S`),caption,warning);
  for(const note of builder.notes)$('#branch-info').append(el('p','muted',note));
  if(builder.gaps.size){
    const [i,gap]=[...builder.gaps][0];
    $('#branch-info').append(el('p','builder-warning',gap.piece
      ?`Step ${i+1} (${nodeName(gap.source)} → ${nodeName(gap.target)}) was a piece of a take that has been deleted, so the chain cannot play, export or be saved. Choose a take for it in the list (different footage), or undo back past it.`
      :`Step ${i+1} (${nodeName(gap.source)} → ${nodeName(gap.target)}) has no take left, so the chain cannot play, export or be saved. A new take of that connection fills the gap when it finishes, while the chain is open here or the next time it is opened.`));
  }
  $('#branch-info').append(el('p','muted',clips.length?'Click a blue connection to add the next step. The same one can be added again and again.':'Click a blue connection to add the first step.'));
  const playFrom=from=>playClips($('#branch-preview'),clips,{captionEl:caption,from,
    caption:i=>`Clip ${i+1} of ${clips.length} · ${nodeName(clips[i].source)} → ${nodeName(clips[i].target)}`,
    onShow:(clip,i)=>{highlightPlaying(clip);markStepPlaying(i);}});
  // A chain with a gap cannot play, so its steps cannot be played from either.
  const column=chainColumn(builder.start,clips,{gaps:builder.gaps,onTake:(i,id)=>{builder.steps[i]=id;builderChanged();},
    onFill:(i,id)=>{builder.steps[i]=id;builder.gaps.delete(i);builderChanged();},
    onPick:complete?i=>{stopBranchVideo();playFrom(i);}:null});
  $('#branch-info').append(column);column.scrollTop=column.scrollHeight;
  const play=actionButton('▶ Play chain',()=>playFrom(0),'Play the clips in the chain back to back. The browser may hitch slightly at each join; Export chain joins them seamlessly. Click a step in the list to play from there');
  const undo=actionButton('Undo last step',()=>{builder.steps.pop();builder.gaps.delete(builder.steps.length);builderChanged();},'Remove the last step of the chain');
  const clear=actionButton('Clear',()=>{builder.steps=[];builder.gaps.clear();builderChanged();},'Remove every step and start again from the first image');
  play.disabled=!complete;undo.disabled=clear.disabled=!clips.length;
  const grid=el('div','branch-grid');
  grid.append(play,complete?exportChainButton(clips):actionButton('Export chain ↓',()=>{}),undo,clear);
  if(!complete)grid.children[1].disabled=true;
  const done=actionButton('Exit Build Chain',stopBuilder);
  done.title='Leave the chain builder (Esc). Save, play or export the chain first; an unsaved chain is not kept.';
  $('#branch-actions').replaceChildren(saveChainRow(builder,clips,complete,()=>{builder.notes=[];renderBuilder();}),grid,done);
}
// Name and save a chain. `state` holds {chainId, name, saved}: the builder itself, or a quick chain's own record.
// Once saved, saving again saves over the same chain; a new one is added to the list. `afterSave` redraws.
function saveChainRow(state,clips,complete,afterSave){
  const row=el('div','chain-save');
  const name=el('input');name.maxLength=80;name.placeholder='Chain name';name.value=state.name;name.setAttribute('aria-label','Chain name');
  const label=()=>state.saved?'Saved ✓':state.chainId?'Save changes':'Save chain';
  const save=actionButton(label(),async()=>{
    const body={name:state.name,clips:clips.map(c=>c.id)};
    const chain=state.chainId?await api('/branches/chains/'+state.chainId,'PUT',body):await api('/branches/chains','POST',body);
    state.chainId=chain.id;state.name=chain.name;state.saved=true;
    branchTree.chains=[chain,...(branchTree.chains||[]).filter(c=>c.id!==chain.id)];
    afterSave();
  },'Save this chain under the name, to open again from the tree\'s side panel (click empty space in the graph)');
  name.oninput=()=>{state.name=name.value;state.saved=false;save.textContent=label();};
  save.disabled=!complete;
  if(!complete)save.title='A chain with a missing step cannot be saved until the gap is filled.';
  row.append(name,save);return row;
}
// A chain drawn down the side panel: every image it visits, in order, with the connection between each pair, its
// length and its take. An image visited twice appears twice, as the footage does. Used by the builder and by quick
// chains; `gaps` are the builder's steps with no take left, and `onTake(i, clip id)` runs when a take is chosen.
function chainColumn(start,clips,{gaps=new Map(),onTake,onPick,onFill}){
  const column=el('div','chain-column');
  // With onPick(i), clicking step i, or the image it starts from, plays the chain from that step (the last image, from
  // the last step). Choosing a take in a step's list does not.
  const pickable=(row,i,what)=>{
    if(!onPick)return;
    row.classList.add('pickable');row.title=`Play the chain from ${what}`;
    row.onclick=e=>{if(!e.target.closest('select'))onPick(Math.min(i,clips.length-1));};
  };
  const image=id=>{
    const n=branchTree.nodes.find(x=>x.id===id),row=el('div','column-node');
    if(n?.thumbnail){const img=el('img');img.src=n.thumbnail;img.alt='';row.append(img);}else row.append(el('div','blank'));
    row.append(el('span','',nodeName(id)));row.title=n?.prompt||'';return row;
  };
  const first=image(start);pickable(first,0,'the start');column.append(first);
  clips.forEach((clip,i)=>{
    if(!clip){
      const gap=gaps.get(i),link=el('div','column-link missing');
      link.append(el('div','column-arrow'),el('span','',gap.piece?'Piece of a deleted take':'No take left'));
      // A piece is never swapped for other footage by itself; a true take between the same images can be chosen here.
      const instead=gap.piece&&onFill&&branchPairs.get(gap.source+'>'+gap.target)?.preferred;
      if(instead){
        const use=el('button','quiet',`Use take ${instead.take}`);use.type='button';
        use.title='Fill this step with the true take between the same two images (different footage from the deleted piece)';
        use.onclick=()=>onFill(i,instead.id);link.append(use);
      }
      column.append(link,image(gap.target));return;
    }
    const pair=pairByClip.get(clip.id),link=el('div','column-link');pickable(link,i,`step ${i+1}`);
    link.append(el('div','column-arrow'),el('span','',`${clip.seconds} s`));
    if(pair.takes.length>1){
      const pick=el('select');pick.setAttribute('aria-label',`Take for step ${i+1}`);
      for(const take of pair.takes){const o=el('option','',`Take ${take.take}`+(take===pair.preferred?' ★':''));o.value=take.id;pick.append(o);}
      pick.value=clip.id;pick.onchange=()=>onTake(i,pick.value);
      link.append(pick);
    }else if(clip.piece){
      link.append(el('span','',`Piece of take ${clipById.get(clip.piece.clip)?.take??'?'} · frames ${clip.piece.start_frame}–${clip.piece.end_frame-1}`));
    }else link.append(el('span','',`Take ${clip.take}`));
    const next=image(clip.target);pickable(next,i+1,i+1<clips.length?`step ${i+2}`:'the last step');
    column.append(link,next);
  });
  return column;
}
// Highlights the step playing now and scrolls the chain (not the page) to keep it in view.
function markStepPlaying(index){
  const list=$('#branch-info .chain-column'),item=list?.querySelectorAll('.column-link')[index];
  if(!item)return;
  list.querySelectorAll('.column-link').forEach(link=>link.classList.toggle('playing',link===item));
  if(item.offsetTop<list.scrollTop||item.offsetTop+item.offsetHeight>list.scrollTop+list.clientHeight)
    list.scrollTop=item.offsetTop-list.clientHeight/2;
}
// Joins the chain into one video on this computer and saves it to the gallery.
function exportChainButton(clips){
  const button=actionButton('Export chain ↓',async()=>{
    button.disabled=true;button.textContent='Joining…';
    try{
      const joined=await api('/branches/sequence','POST',{clips:clips.map(c=>c.id)});
      const download=el('a','quiet','Download MP4');download.href=`/api/assets/${joined.id}/file`;download.download=joined.id+'.mp4';
      const saved=el('div','branch-saved');
      saved.append(el('p','muted','Saved to the gallery as one video.'),download,actionButton('View in gallery',()=>openAsset(joined)));
      $('#branch-actions').append(saved);refreshGallery();
    }finally{button.disabled=false;button.textContent='Export chain ↓';}
  },'Join the clips into one MP4 on this PC, dropping the repeated frame at each join, and save it to the gallery');
  return button;
}
$('#export-selected').onclick=run(async()=>{
  // A selected connection stands for every take between its two images.
  const groupOf=id=>branchTree.groups?.find(g=>'gblock:'+g.id===id);
  const items=cy?[...new Set(cy.$(':selected').map(e=>e.id()).flatMap(id=>{const p=pairOfEdge(id),g=groupOf(id);return p?[...p.takes,...p.pending].map(c=>c.id):g?g.members:[id];}))]:[];
  if(!items.length){notice('Select images and connections to export first: shift-click them, or shift-drag a box around them.');return;}
  const button=$('#export-selected');button.disabled=true;button.textContent='Exporting…';
  try{
    const r=await fetch('/api/branches/export',{method:'POST',headers:{'X-PixAnvil':'local','Content-Type':'application/json'},body:JSON.stringify({items})});
    if(!r.ok){const data=await r.json().catch(()=>({}));throw new Error(typeof data.detail==='string'?data.detail:'Export failed');}
    // The server names the zip after the tree.
    // A name with spaces or other characters arrives encoded, as filename*=utf-8''...
    const disposition=r.headers.get('content-disposition')||'';
    const encoded=/filename\*=utf-8''([^;]+)/i.exec(disposition)?.[1],plain=/filename="?([^";]+)"?/i.exec(disposition)?.[1];
    const link=el('a');link.href=URL.createObjectURL(await r.blob());link.download=encoded?decodeURIComponent(encoded):plain||'branches.zip';
    link.click();setTimeout(()=>URL.revokeObjectURL(link.href),60000);notice('');
  }finally{button.disabled=false;button.textContent='Export selected';}
});
function chainHeading(clips){
  const seconds=Math.round(clips.reduce((sum,c)=>sum+(c.seconds||0),0)*10)/10;
  return el('span','eyebrow',`CHAIN · ${count(clips.length,'STEP','STEPS')} · ${seconds} S`);
}
// ---- A connection's panel: its takes, the preferred one playing, and its label. ----
function showBranchPair(p,playing=p?.preferred){
  if(!p)return;
  stopBranchVideo();
  let video=null;
  if(playing){video=playOne($('#branch-preview'),playing);highlightPlaying(playing);}
  else $('#branch-preview').replaceChildren(el('p','muted',p.rendering?'The first take is rendering.':'The first take is queued.'));
  const onTheWay=[p.rendering?`${p.rendering} rendering`:'',p.queued?`${p.queued} queued`:''].filter(Boolean).join(' · ');
  const whole=p.trim&&clipById.get(p.trim);
  const heading=p.trim?[`piece of take ${whole?.take??'?'}`,pairName(p),`frames ${playing.piece.start_frame}–${playing.piece.end_frame-1}`]
    :[count(p.takes.length,'take','takes'),pairName(p),onTheWay];
  $('#branch-info').replaceChildren(el('span','eyebrow',heading.filter(Boolean).join(' · ').toUpperCase()));
  if(playing)$('#branch-info').append(el('p','',playing.prompt));
  const actions=[];
  if(video&&playing.fps){frameClip=playing;actions.push(fromHere(playing,video));}
  if(p.queued){
    const queued=queueOrder(activeJobs).filter(j=>j.state==='queued'&&p.pending.some(c=>c.job_id===j.id));
    const ahead=queueOrder(activeJobs).filter(j=>j.state==='queued').findIndex(j=>queued.some(q=>q.id===j.id));
    if(ahead>0){
      // Moved last to first, so the first of them ends up at the very front.
      actions.push(actionButton(`⇡ Move queued ${p.queued===1?'take':'takes'} to front`,async()=>{
        for(const j of [...queued].reverse())await api(`/jobs/${j.id}/front`,'POST');
        await refreshJobs();showBranchPair(p,playing);
      },`Start this connection's ${count(p.queued,'queued take','queued takes')} next, ahead of everything else waiting, as soon as the job running now finishes`));
    }
  }
  if(p.trim){
    $('#branch-info').append(el('p','muted','A piece of one take, between two of its cut points (a dotted line). It always plays that take\'s frames; New take makes a clip of its own between these images, drawn as a solid line beside it.'));
    const grid=el('div','branch-grid');
    grid.append(actionButton('New take ↗',()=>newTake(p,playing),'Open Generate to make a new clip between these two images, with this take\'s settings and a new seed. It is drawn as a solid line of its own beside this piece'),
      actionButton('Build chain…',()=>startBuilder(p.source,[playing]),'Change to picking connections one at a time to build a chain: any direction, loops and repeats, with a take for each step'),
      actionButton('View in gallery',async()=>openAsset(await api('/assets/'+p.trim)),'Open the whole take this piece is part of in the Gallery viewer'));
    actions.push(grid);
  }
  else if(p.takes.length){
    $('#branch-info').append(pairLabelField(p),takeList(p,playing));
    const grid=el('div','branch-grid');
    grid.append(actionButton('▶ Play all takes',()=>playAllTakes(p),'Play every take of this connection one after another, looping'),
      actionButton('Open take gallery',()=>openTakeGallery(p),'Show every take in a grid to compare them, choose the preferred one, or delete several'),
      actionButton('New take ↗',()=>newTake(p,playing||p.preferred),'Open Generate to make another version between these two images, with this take\'s settings and a new seed'),
      actionButton('Build chain…',()=>startBuilder(p.source,[playing||p.preferred]),'Change to picking connections one at a time to build a chain: any direction, loops and repeats, with a take for each step'));
    if(playing)grid.append(actionButton('View in gallery',async()=>openAsset(await api('/assets/'+playing.id)),'Open this take in the Gallery viewer'));
    actions.push(grid);
  }
  $('#branch-actions').replaceChildren(...actions);
}
// Stats label (automatic) or custom label (exactly what was typed). Switching back to stats keeps the typed text.
function pairLabelField(p){
  const mode=el('select');mode.title='Stats label: the preferred take\'s length and number, updated automatically. Custom label: your own text';
  for(const [value,text] of [['stats','Stats label'],['custom','Custom label']]){const o=el('option','',text);o.value=value;mode.append(o);}
  mode.value=p.labelMode;
  const input=el('input');input.maxLength=60;input.placeholder='e.g. Leap';input.value=p.label;input.hidden=p.labelMode!=='custom';
  const save=run(async()=>{
    await api('/branches/pairs','PUT',{clip_id:p.takes[0].id,label_mode:mode.value,label:input.value});
    p.labelMode=mode.value;p.label=input.value.trim();cy?.getElementById(p.id).data('label',pairCaption(p));
  });
  mode.onchange=()=>{input.hidden=mode.value!=='custom';if(mode.value==='custom')input.focus();save();};
  input.onchange=save;
  const field=el('div','pair-label');field.append(el('span','','Label'),mode,input);return field;
}
function takeList(p,playing){
  const list=el('div','take-list');
  for(const take of p.takes){
    const row=el('div','take-row'+(take===playing?' playing':''));
    const play=el('button','take-play',`Take ${take.take} · ${take.seconds} s${take.seen===false?' · new':''} · ${take.prompt}`);play.type='button';play.title=take.prompt;
    play.onclick=()=>showBranchPair(p,take);
    const star=el('button','take-icon',take.preferred?'★':'☆');star.type='button';star.disabled=take.preferred;
    star.title=take.preferred?'The preferred take':'Make this the preferred take';star.setAttribute('aria-label',star.title);
    star.onclick=run(async()=>{await api('/branches/pairs','PUT',{clip_id:take.id,preferred:true});await reloadPair(p.key,take.id);});
    const remove=el('button','take-icon','🗑');remove.type='button';remove.title='Delete this take';remove.setAttribute('aria-label',`Delete take ${take.take}`);
    remove.onclick=run(async()=>{if(await deleteTakes([take]))await reloadPair(p.key,playing?.id);});
    row.append(play,star,remove);list.append(row);
  }
  return list;
}
function playAllTakes(p){
  stopBranchVideo();
  showBranchPair(p,null);
  const caption=el('p','take-caption');$('#branch-info').querySelector('.eyebrow').after(caption);
  const rows=[...$('#branch-info').querySelectorAll('.take-row')];
  playClips($('#branch-preview'),p.takes,{captionEl:caption,caption:(i,pass)=>`Take ${p.takes[i].take} (${i+1} of ${p.takes.length})`+(pass>1?' · looped':''),
    onShow:take=>{highlightPlaying(take);rows.forEach((row,i)=>row.classList.toggle('playing',p.takes[i]===take));}});
}
// Opens Generate with a take's settings, both of the pair's images and a new random seed, so what it makes lands
// on the same connection as another take.
function newTake(p,take){return generateBetween(p.source,p.target,take);}
// Opens Generate for a clip from one image to another (the same image for a loop), with a new random seed. Settings
// come from `base`, a clip, when given; otherwise from the start image, as Extend forward does. A frame not yet
// saved is saved first, as Extend does.
async function generateBetween(startId,endId,base){
  const ends=[branchNode(startId),branchNode(endId)];
  if(!ends.every(canConnect))throw new Error('A clip between two images needs both, and one of them was deleted or has no saved frame.');
  const start=await realNode(ends[0]),end=startId===endId?start:await realNode(ends[1]);
  const both=w=>w.start_image&&w.end_image;
  const fallback=workflows.find(w=>both(w)&&w.available)||workflows.find(both);
  let recipe;
  if(base){
    recipe=(await api('/assets/'+(base.piece?.clip||base.id))).recipe;
    recipe={...recipe,workflow:workflows.find(w=>w.id===recipe.workflow&&both(w))?recipe.workflow:fallback?.id||recipe.workflow};
  }else recipe={...start.recipe,workflow:fallback?.id||start.recipe.workflow,model:'',steps:null,cfg:null,width:null,height:null,frames:null,
    refinement:null,negative:'',emphasis:[],prompt:start.recipe.operation==='import'?'':start.recipe.prompt};
  endEditing(false);
  await restoreRecipe({...recipe,operation:'img2vid',source_asset_id:start.id,end_asset_id:end.id,seed:'-1',count:1,variation_seed:'-1'});
  $('#viewer').close();tab('generate');
  notice(toolCapabilities.img2vid?.available?'':toolCapabilities.img2vid?.issues?.join('; ')||'Connect to SPARK to animate images.');
}
// ---- Dragging a new connection off an image's side. ----
// The outer SIDE of an image's width at each side starts a connection instead of moving the image: drag off the
// right side to choose what comes after it, off the left side to choose what comes before. Dropping on an image
// (any part of it) connects the two; dropping on the ghost Extend image beside it extends forward or backward, and
// dropping on empty space cancels. Nothing is queued: Generate opens filled in.
let connectDrag=null;
function branchNode(id){return branchTree?.nodes.find(n=>n.id===id);}
// The clip whose settings a new clip from this image starts with: the latest clip leaving it, else the clip that made it.
function baseClipFor(start){
  const finished=branchTree.clips.filter(c=>!c.pending).sort((a,b)=>a.created.localeCompare(b.created));
  return finished.filter(c=>c.source===start).at(-1)||finished.find(c=>c.target===start);
}
function canConnect(n){return !!n&&n.available&&['image','virtual'].includes(n.kind);}
function graphPosition(event){
  const box=$('#branch-graph').getBoundingClientRect(),pan=cy.pan(),zoom=cy.zoom();
  return {x:(event.clientX-box.left-pan.x)/zoom,y:(event.clientY-box.top-pan.y)/zoom};
}
// Which side of a node a graph position is on: 'right', 'left', or null for the middle or outside.
function sideAt(node,pos){
  const at=node.position(),dx=pos.x-at.x,half=NODE_W/2,inner=half-NODE_W*SIDE;
  if(Math.abs(pos.y-at.y)>NODE_H/2||Math.abs(dx)>half)return null;
  return dx>inner?'right':dx<-inner?'left':null;
}
function imageNodeAt(pos){
  return cy.nodes('.image, .virtual').filter(node=>{
    const at=node.position();return Math.abs(pos.x-at.x)<=NODE_W/2&&Math.abs(pos.y-at.y)<=NODE_H/2;
  })[0];
}
// Runs before Cytoscape sees the press, so an image pressed on its side is not picked up and moved.
function startConnectDrag(event){
  if(!cy||builder||event.button!==0||event.shiftKey)return;
  const pos=graphPosition(event),node=imageNodeAt(pos);
  const side=node&&canConnect(branchNode(node.id()))?sideAt(node,pos):null;
  if(!side)return;
  node.ungrabify();cy.userPanningEnabled(false);cy.boxSelectionEnabled(false);
  connectDrag={from:node.id(),side,start:pos,active:false,target:null};
}
// Lights the side of an image a drag would start from, or clears it when `node` is null.
function showSideHover(node,side){
  const hover=cy.getElementById('side-hover'),key=node?node.id()+':'+side:'';
  if(hover.nonempty()&&hover.data('key')===key)return;
  cy.remove(hover);
  if(!node)return;
  const at=node.position();
  cy.add({group:'nodes',data:{id:'side-hover',key,label:''},classes:'side-hover',grabbable:false,selectable:false,
    position:{x:at.x+(NODE_W-NODE_W*SIDE)/2*(side==='right'?1:-1),y:at.y}});
}
// Where the ghost Extend image goes: a column right (or left) of the image dragged from, moved a row at a time until
// it overlaps nothing, trying above before below.
function extendGhostPosition(from,direction){
  const at=cy.getElementById(from).position(),x=at.x+direction*COLUMN;
  const taken=y=>cy.nodes('.image, .virtual, .pending, .missing').some(n=>{
    const p=n.position();return Math.abs(p.x-x)<NODE_W+20&&Math.abs(p.y-y)<NODE_H+20;
  });
  for(const step of [0,-1,1,-2,2,-3,3]){const y=at.y+step*ROW;if(!taken(y))return {x,y};}
  return {x,y:at.y-4*ROW};
}
function moveConnectDrag(pos){
  const drag=connectDrag;
  if(!drag.active){
    // A few pixels of movement first, so a click on a side still opens the image.
    if(Math.hypot(pos.x-drag.start.x,pos.y-drag.start.y)*cy.zoom()<6)return;
    drag.active=true;
    const fromRight=drag.side==='right';
    cy.add({group:'nodes',data:{id:'drag-end'},classes:'drag-end',position:{...pos},grabbable:false,selectable:false});
    cy.add({group:'edges',data:{id:'drag-line',source:fromRight?drag.from:'drag-end',target:fromRight?'drag-end':drag.from},
      classes:'drag-line '+(fromRight?'from-right':'from-left'),selectable:false});
    // Dragging off a right side lands on left sides, and the other way round; the same image counts, for a loop.
    const offset=(NODE_W-NODE_W*SIDE)/2*(fromRight?-1:1);
    for(const n of branchTree.nodes.filter(n=>canConnect(n)&&cy.getElementById(n.id).nonempty())){
      const at=cy.getElementById(n.id).position();
      cy.add({group:'nodes',data:{id:'drop:'+n.id,label:''},classes:'drop-zone',position:{x:at.x+offset,y:at.y},grabbable:false,selectable:false});
    }
    // Dropping on the ghost image extends; dropping on empty space cancels.
    cy.add({group:'nodes',data:{id:'extend-ghost',label:fromRight?'Extend forward →':'← Extend backward'},classes:'extend-ghost',
      position:extendGhostPosition(drag.from,fromRight?1:-1),grabbable:false,selectable:false});
    showSideHover(null);
    $('#branch-graph').style.cursor='crosshair';
  }
  cy.getElementById('drag-end').position({...pos});
  const ghost=cy.getElementById('extend-ghost').position(),over=imageNodeAt(pos);
  if(Math.abs(pos.x-ghost.x)<=NODE_W/2&&Math.abs(pos.y-ghost.y)<=NODE_H/2)drag.target='extend';
  else drag.target=over&&canConnect(branchNode(over.id()))?over.id():null;
  cy.nodes('.drop-zone').forEach(zone=>zone.toggleClass('hover',zone.id()==='drop:'+drag.target));
  cy.getElementById('extend-ghost').toggleClass('hover',drag.target==='extend');
}
function endConnectDrag(){
  const drag=connectDrag;connectDrag=null;
  cy.remove('.drag-line, .drag-end, .drop-zone, .extend-ghost');
  cy.getElementById(drag.from).grabify();cy.userPanningEnabled(true);cy.boxSelectionEnabled(true);
  $('#branch-graph').style.cursor='';
  return drag;
}
async function dropConnectDrag(){
  const drag=endConnectDrag();
  // Released on empty space, or never moved: nothing happens.
  if(!drag.active||!drag.target)return;
  const fromRight=drag.side==='right';
  if(drag.target!=='extend'){
    const [start,end]=fromRight?[drag.from,drag.target]:[drag.target,drag.from];
    // An existing connection gets a new take of its preferred one. A new connection starts from the settings of the
    // latest clip leaving its start image, else the clip that made that image.
    const pair=branchPairs.get(start+'>'+end);
    if(pair?.preferred)return newTake(pair,pair.preferred);
    return generateBetween(start,end,baseClipFor(start));
  }
  const node=await realNode(branchNode(drag.from));
  if(fromRight)startImageTool('img2vid',node);else extendBackwards(node);
}
function deleteTakes(takes){return deleteItems(takes,`take ${takes[0].take}`,'takes');}
// Deletes gallery items after asking; `one` names a single item ("take 2"), `many` the plural noun.
async function deleteItems(items,one,many){
  if(items.some(item=>item.piece))throw new Error('A piece of a longer take has no delete of its own: remove its split (on the split image) or delete the whole take.');
  const what=items.length===1?one:`${items.length} ${many}`;
  // Splits of a take are drawn as pieces of it, so they go with it; the split images stay in the gallery.
  const split=branchTree?.clips.some(c=>c.piece&&items.some(item=>item.id===c.piece.clip));
  if(!confirm(`Delete ${what}? This removes ${items.length===1?'it and the job that made it':'them and the jobs that made them'} permanently.`+
    (split?' Its split pieces in Branches go with it; the split images stay in the gallery.':'')))return false;
  for(const item of items)await api('/assets/'+item.id,'DELETE');
  refreshGallery();return true;
}
// After a change to a pair: reload the tree, then show the pair again if it still has any clips.
async function reloadPair(key,playingId){
  branchSignature='';await branchTask(()=>loadTree(branchOpenId).catch(()=>loadTrees()));
  const pair=branchTree&&branchPairs.get(key);
  if(pair)showBranchPair(pair,pair.takes.find(t=>t.id===playingId)||pair.preferred);else clearBranchPanel();
}
// ---- Set viewer: a set of items in one dialog -- a pair's takes, or a gallery stack (a batch or a take set).
// A view gives its items and may give a title, a noun ('take'), a label for each item, a hint, and prefer, newTake,
// reload and closed actions. Items that are images are shown; Play all appears when every item is a video.
let setView=null;
function openTakeGallery(p){
  const view=pair=>({title:['TAKES',pairName(pair)].filter(Boolean).join(' · '),items:pair.takes,preferredId:pair.preferred?.id,
    prefer:item=>api('/branches/pairs','PUT',{clip_id:item.id,preferred:true}),
    newTake:item=>newTake(pair,item),
    reload:async()=>{
      branchSignature='';await branchTask(()=>loadTree(branchOpenId).catch(()=>loadTrees()));
      const next=branchTree&&branchPairs.get(pair.key);return next?.takes.length?view(next):null;
    },
    closed:()=>{const next=branchTree&&branchPairs.get(pair.key);if(next)showBranchPair(next);else clearBranchPanel();}});
  stopBranchVideo();openSetViewer(view(p));
}
function openSetViewer(view,playingId){
  setView={noun:'take',label:setNumber,...view,selected:new Set(),
    playing:view.items.find(i=>i.id===playingId)||view.items.find(i=>i.id===view.preferredId)||view.items[0]};
  $('#set-hint').textContent=view.hint||`Click a ${setView.noun} to play it. Shift-click or Ctrl-click to select several.`;
  $('#set-viewer').setAttribute('aria-label',setView.title);
  renderSetViewer();playSetItem(setView.playing);
  if(!$('#set-viewer').open)$('#set-viewer').showModal();
}
function setNumber(item){return `Take ${item.take}`;}
function renderSetViewer(){
  const v=setView;
  $('#set-title').textContent=`${v.title} · ${count(v.items.length,v.noun,v.noun+'s').toUpperCase()}`;
  $('#set-grid').replaceChildren(...v.items.map(item=>{
    const card=el('button','set-card');card.type='button';card.dataset.id=item.id;card.title=item.prompt;
    const img=el('img');img.src=item.thumbnail;img.alt='';img.loading='lazy';
    card.append(img,el('span','',v.label(item)+(item.seconds!=null?` · ${item.seconds} s`:'')+(item.id===v.preferredId?' ★':'')));
    card.onclick=e=>{
      if(e.shiftKey||e.ctrlKey||e.metaKey){v.selected.has(item.id)?v.selected.delete(item.id):v.selected.add(item.id);renderSetActions();markSetCards();}
      else playSetItem(item);
    };
    return card;
  }));
  markSetCards();renderSetActions();
}
function markSetCards(){
  for(const card of $('#set-grid').children){
    card.classList.toggle('playing',card.dataset.id===setView.playing?.id);
    card.classList.toggle('in-play-all',!!setView.playingAll&&card.dataset.id!==setView.playing?.id);
    card.classList.toggle('selected',setView.selected.has(card.dataset.id));
  }
}
function renderSetActions(){
  const v=setView,item=v.playing,actions=[];
  if(v.items.every(i=>i.video!==false))actions.push(actionButton(`▶ Play all ${v.noun}s`,playAllInSet,`Play every ${v.noun} one after another, looping. The playing one is outlined in orange, the rest in gray`));
  if(v.prefer&&item&&item.id!==v.preferredId)actions.push(actionButton('★ Make preferred',async()=>{await v.prefer(item);await reloadSet(item.id);},'Make this the take used for this connection in Branches chains and exports'));
  if(v.newTake&&item)actions.push(actionButton('New take ↗',async()=>{closeSetViewer();await v.newTake(item);},'Open Generate to make another version between the same two images, with this take\'s settings and a new seed'));
  if(item)actions.push(actionButton('Delete',async()=>{if(await deleteItems([item],v.label(item).toLowerCase(),v.noun+'s'))await reloadSet();},`Delete this ${v.noun} and its files from this PC`),
    actionButton(v.viewLabel||'View in gallery',async()=>{closeSetViewer();openAsset(await api('/assets/'+(item.piece?.clip||item.id)));},'Open it in the normal viewer, with its settings and all its actions'));
  if(v.selected.size){
    const chosen=v.items.filter(i=>v.selected.has(i.id));
    const remove=actionButton(`Delete selected (${chosen.length})`,async()=>{if(await deleteItems(chosen,v.label(chosen[0]).toLowerCase(),v.noun+'s'))await reloadSet(item?.id);});
    remove.classList.add('danger');actions.push(remove);
  }
  $('#set-actions').replaceChildren(...actions);
}
function playSetItem(item){
  setView.playing=item;setView.playingAll=false;markSeen([item]);
  if(item.video===false){stopVideos($('#set-player'));const img=el('img');img.src=item.file;img.alt=item.prompt;$('#set-player').replaceChildren(img);}
  else playOne($('#set-player'),item);
  $('#set-caption').textContent=`${setView.label(item)} · ${item.prompt}`;
  markSetCards();renderSetActions();
}
function playAllInSet(){
  const v=setView;v.playingAll=true;
  playClips($('#set-player'),v.items,{captionEl:$('#set-caption'),caption:(i,pass)=>`${v.label(v.items[i])} (${i+1} of ${v.items.length})`+(pass>1?' · looped':''),
    onShow:item=>{v.playing=item;markSetCards();renderSetActions();}});
}
async function reloadSet(playingId){
  const next=await setView.reload();
  if(!next){closeSetViewer();return;}
  openSetViewer(next,playingId);
}
function closeSetViewer(){if($('#set-viewer').open)$('#set-viewer').close();}
$('#close-set-viewer').onclick=closeSetViewer;
$('#set-viewer').addEventListener('close',()=>{stopVideos($('#set-player'));const v=setView;setView=null;v?.closed?.();});
function actionButton(label,handler,title){const b=el('button','quiet',label);b.type='button';b.onclick=run(handler);if(title)b.title=title;return b;}
// A virtual node is saved as a gallery image the first time something is built from it.
function realNode(n){return n.kind==='image'?api('/assets/'+n.asset_id):api(`/branches/nodes/${encodeURIComponent(n.id)}/real`,'POST');}
function showBranchNode(n){
  if(!n)return;
  stopBranchVideo();
  if(n.image){const img=el('img');img.src=n.image;img.alt=n.prompt;$('#branch-preview').replaceChildren(img);}
  else $('#branch-preview').replaceChildren(el('p','muted',{pending:'This clip is still rendering.',missing:'This image was deleted. The clips made from it are kept.'}[n.kind]||'This clip was made before last frames were saved, so its end cannot be extended from.'));
  const label=n.split?`SPLIT · FRAME ${n.split.frame} OF ${n.split.frames-1}`:n.kind==='missing'?'DELETED IMAGE':n.kind==='pending'?'ON ITS WAY':n.kind==='virtual'?(n.frame==='last'?'LAST FRAME · NOT SAVED YET':'FIRST FRAME · NOT SAVED YET'):'IMAGE';
  $('#branch-info').replaceChildren(el('span','eyebrow',label),el('p','',n.prompt));
  if(n.label_key)$('#branch-info').append(labelField(n));
  const actions=[];
  if(n.available&&n.kind!=='pending'){
    // Two rows: build backward or forward, then look at the image or edit it into a new one.
    const gallery=actionButton('View in gallery',async()=>openAsset(await api('/assets/'+n.asset_id)),'Open this image in the Gallery viewer');
    if(n.kind!=='image'){gallery.disabled=true;gallery.title='This frame is saved to the gallery once something is built from it.';}
    // First row: make a clip that ends here, starts and ends here, or starts here. Second row: view or edit it.
    const extend=el('div','branch-grid three');
    extend.append(actionButton('← Extend backward',async()=>extendBackwards(await realNode(n)),'Make a clip that ends on this image: Generate opens with this image as the end image'),
      actionButton('↻ Loop take',()=>generateBetween(n.id,n.id,baseClipFor(n.id)),'Make a clip that starts and ends on this image, a loop: Generate opens with this image as both the start and the end image'),
      actionButton('Extend forward →',async()=>startImageTool('img2vid',await realNode(n)),'Make a clip that starts from this image: Generate opens with this image as the start image'));
    const grid=el('div','branch-grid');
    grid.append(gallery,actionButton('Edit into new ↗',async()=>startImageTool('edit',await realNode(n)),'Make a new image from this one by written instruction (Edit). This image is kept'));
    actions.push(extend,grid);
  }
  if(n.kind!=='pending'&&[...branchPairs.values()].some(p=>p.preferred&&p.source===n.id))
    actions.push(actionButton('Build chain from here…',()=>startBuilder(n.id),'Change to picking connections one at a time to build a chain: any direction, loops and repeats, with a take for each step, starting at this image'));
  if(n.split){
    const remove=actionButton('Remove split',async()=>{
      if(!confirm('Remove this split? Its image and the two pieces through it are removed; the take itself is kept.'))return;
      await api('/branches/splits/'+encodeURIComponent(n.id),'DELETE');
      branchSignature='';await branchTask(()=>loadTree(branchOpenId).catch(()=>loadTrees()));clearBranchPanel();
    },'Remove this split: its image and the two pieces through it. The take itself is kept');
    if(n.split.in_use.length){remove.disabled=true;remove.title=`Cannot remove this split while it is in use: ${n.split.in_use.join('; ')}. Delete those first.`;}
    actions.push(remove);
  }
  if(n.added&&!branchTree.clips.some(c=>c.source===n.id||c.target===n.id))
    actions.push(actionButton('Remove from Branches',async()=>{await api('/branches/images/'+n.asset_id,'DELETE');branchOpenId=null;await showBranches();},'Take this image out of Branches. It stays in the gallery'));
  $('#branch-actions').replaceChildren(...actions);
}
// A short name such as A1, shown on the node and used for exported file names.
function labelField(n){
  const input=el('input');input.maxLength=40;input.placeholder=n.default_label||'e.g. A1';input.value=n.label||'';
  input.onchange=run(async()=>{
    await api('/branches/labels/'+encodeURIComponent(n.label_key),'PUT',{label:input.value});
    n.label=input.value.trim();cy?.getElementById(n.id).data('label',nodeCaption(n));
  });
  const field=el('label','branch-label','Label');field.append(input);return field;
}
// Building backwards: the node becomes the clip's end image, and the clip has no start image.
function extendBackwards(asset){
  endEditing(false);
  const w=workflows.find(w=>w.end_image&&w.available)||workflows.find(w=>w.end_image);
  sourceAsset=null;endAsset=asset;
  loadRecipe({...asset.recipe,operation:'img2vid',workflow:w?.id||asset.recipe.workflow,model:'',source_asset_id:null,end_asset_id:asset.id,
    prompt:asset.recipe.operation==='import'?'':asset.recipe.prompt,steps:null,cfg:null,width:null,height:null,frames:null,refinement:null,
    negative:'',emphasis:[],seed:'-1',count:1,variation_seed:'-1'});
  $('#viewer').close();tab('generate');
  notice(toolCapabilities.img2vid?.available?'':toolCapabilities.img2vid?.issues?.join('; ')||'Connect to SPARK to animate images.');
}
async function updateBranchButton(a){
  const button=$('#branch-image');button.hidden=true;
  // A joined chain is not a step in a tree; it shows the clips it was made from, while they still exist.
  if(a.recipe.operation==='sequence'){
    // Older exports kept only their clip ids, so a deleted clip in one cannot be replaced by another take.
    const steps=a.recipe.chain||(a.recipe.clips||[]).map(clip=>({clip}));
    let found=null;
    for(const step of steps){
      for(const id of [step.clip,step.start_key].filter(Boolean)){found=await api('/branches/'+encodeURIComponent(id)).catch(()=>null);if(found)break;}
      if(found)break;
    }
    if(selected?.id!==a.id||!found)return;
    button.textContent='Open chain in builder';button.title='Open this chain in the Branches chain builder, with the same steps and takes';
    button.onclick=()=>{$('#viewer').close();openInBranches(found.id,[],{steps});};
    button.hidden=false;return;
  }
  const found=await api('/branches/'+a.id).catch(()=>null);
  if(selected?.id!==a.id)return;
  // A clip in Branches can be split from here too.
  $('#split-image').hidden=!(found&&isVideo(a)&&a.recipe.fps);
  if(found){button.textContent='Show in branches';button.title='Open the Branches tree this item belongs to';button.onclick=()=>{$('#viewer').close();openInBranches(found.id);};}
  else{
    button.textContent='Add to Branches';button.title='Start a Branches tree from this item, to build clips forward and backward from it';
    // A clip joins through its first frame; an image is listed as a tree of its own.
    button.onclick=run(async()=>{
      const id=isVideo(a)?(await api(`/branches/nodes/${encodeURIComponent(a.id+':first')}/real`,'POST')).id:(await api('/branches/images','POST',{asset_id:a.id})).tree;
      $('#viewer').close();await refreshGallery();openInBranches(id);
    });
  }
  button.hidden=false;
}
$('#back-to-trees').onclick=()=>{branchOpenId=null;run(showBranches)();};
$('#fit-tree').onclick=()=>cy?.fit(undefined,40);
$('#tidy-tree').onclick=run(async()=>{
  if(!branchTree||!confirm('Lay out this whole tree again? Positions you set by hand are replaced.'))return;
  await api('/branches/layout','PUT',{positions:Object.fromEntries(branchTree.nodes.map(n=>[n.id,null]))});
  // Boxes are refitted around their members' new places.
  for(const g of branchTree.groups||[]){await api('/branches/groups/'+g.id,'PUT',{clear_box:true});g.box=null;}
  branchTree.positions={};await branchTask(()=>drawTree(branchTree,true));
});
$('#tree-name').onchange=run(async()=>{if(!branchTree)return;await api(`/branches/${encodeURIComponent(branchTree.id)}/name`,'PUT',{name:$('#tree-name').value});branchSignature='';await showBranches();});
document.addEventListener('keydown',e=>{
  if(e.key==='Escape'&&builder&&!document.querySelector('dialog[open]')&&!$('#branches').hidden){stopBuilder();return;}
  if((e.key==='f'||e.key==='F')&&!e.ctrlKey&&!e.metaKey&&!e.altKey&&cy&&!$('#tree-view').hidden&&!$('#branches').hidden
     &&!e.target.closest('input,textarea,select')&&!document.querySelector('dialog[open]'))cy.fit(undefined,40);
});
async function connection(){const c=await api('/connection');$('#connection-dot').classList.toggle('ready',c.state==='ready');$('#connection-label').textContent=c.state==='ready'&&c.startup?.state!=='starting'?'Connected · ready':c.state==='starting'||c.startup?.state==='starting'?(/^Restart/.test(c.startup?.message||'')?'Restarting ComfyUI…':'Starting ComfyUI…'):'Unavailable';$('#start-comfy').hidden=c.state==='ready';$('#start-comfy').disabled=c.state==='starting';$('#connection-detail').textContent=c.state==='ready'?`Connected to ${c.url}`:(c.startup?.message||c.error||'');if(c.state==='ready'&&!workflows.length)await loadWorkflows();}
async function loadWorkflows(){try{workflows=(await api('/workflows')).items;toolCapabilities=await api('/image-tools');$('#upscale-model').replaceChildren(...(toolCapabilities.upscale?.models||[]).filter(m=>m==='RealESRGAN_x4plus.pth').map(m=>{const o=el('option','',m);o.value=m;return o;}));setMode(mode(),$('#workflow').value||'flux-dev');setModelOptions($('#workflow').value);refinementModels();const draft=localStorage.getItem('pixanvil-draft');// A fresh visit always starts with a random seed; a fixed seed lasts only until the page is reloaded.
  if(draft)await restoreRecipe({...JSON.parse(draft),seed:'-1'});}catch(e){$('#workflow-description').textContent=e.message;$('#generate-button').disabled=true;}}
const restartComfy=run(async()=>{
  if(!confirm('Restart ComfyUI on SPARK? It takes a minute or two; queued jobs wait until it is back. Nothing else on SPARK is touched.'))return;
  await api('/connection/restart','POST');notice('Restarting ComfyUI on SPARK. Status will update in the sidebar.');await connection();
});
$('#restart-comfy').onclick=restartComfy;
$('#start-comfy').onclick=run(async()=>{await api('/connection/start','POST');notice('Starting ComfyUI on SPARK. Status will update here.');await connection();});
$('#settings-form').onsubmit=run(async e=>{e.preventDefault();await api('/settings','PUT',{library:$('#library').value,comfy_url:$('#comfy-url').value,ssh_host:$('#ssh-host').value});workflows=[];notice('Settings saved. Existing images remain linked to their original files.');await connection();});$('#discover').onclick=run(async()=>{const d=await api('/discover');$('#discovery-result').textContent=d.addresses.length?`${d.hostname} → ${d.addresses.join(', ')}`:d.error;if(d.addresses.length){$('#comfy-url').value=`http://${d.hostname}:8188`;$('#ssh-host').value=`exordium@${d.hostname}`;}});
async function readMetadata(file){const form=new FormData();form.append('file',file);metadata=await api('/inspect','POST',form);$('#metadata-content').textContent=JSON.stringify(metadata.recipe||metadata.raw,null,2);$('#metadata-notice').textContent=metadata.notice||`Recovered ${metadata.format} settings. Review before generating.`;$('#load-metadata').hidden=!metadata.recipe;$('#metadata-dialog').showModal();}
$('#metadata-file').onchange=run(e=>{const file=pickedFile(e);if(file)return readMetadata(file);});dropZone($('#metadata-drop'),readMetadata);
// An image dropped on the prompt box is read the same way. Dragged text is not a file, so it still lands in the box as text.
dropZone($('#prompt'),readMetadata);$('#close-metadata').onclick=()=>$('#metadata-dialog').close();$('#load-metadata').onclick=run(async()=>{endEditing(false);await restoreRecipe(metadata.recipe);$('#metadata-dialog').close();});
async function init(){tab(location.hash.slice(1)||'gallery');const settings=await api('/settings');$('#library').value=settings.library;$('#comfy-url').value=settings.comfy_url;$('#ssh-host').value=settings.ssh_host;await Promise.all([refreshGallery(),refreshPresets(),refreshJobs(),connection()]);setInterval(()=>refreshJobs().catch(()=>{}),2000);setInterval(()=>connection().catch(()=>{}),10000);}
run(init)();

// ---- Save and load history (pixanvil_app/history.py): an export or import runs on the server; this shows its progress. ----
let historyTask=null,historyUpload=null;
function showHistoryProgress(stage,done,total,detail=''){
  $('#history-progress').hidden=false;
  $('#history-bar').max=total||1;$('#history-bar').value=total?done:0;
  $('#history-stage').textContent=stage+(detail?` · ${detail}`:'');
}
function historyBusy(busy){$('#export-history').disabled=$('#import-history').disabled=$('#verify-history').disabled=busy;if(!busy)$('#history-progress').hidden=true;}
async function followHistoryTask(task){
  historyTask=task;
  try{
    for(;;){
      const total=task.bytes_total||task.files_total;
      showHistoryProgress(task.stage,task.bytes_total?task.bytes_done:task.files_done,total,task.files_total?`${task.files_done} of ${task.files_total} files`:'');
      if(task.finished)break;
      // An import pauses when saved chains here and in the zip differ, until a choice is sent for each.
      if(task.conflicts){
        const choices=await askChainChoices(task.conflicts);
        task=await api(`/library/tasks/${task.id}/${choices?'choices':'cancel'}`,'POST',choices?{choices}:undefined);
        continue;
      }
      await new Promise(resolve=>setTimeout(resolve,500));
      task=await api('/library/tasks/'+task.id);
    }
  }finally{historyTask=null;}
  if(task.error)throw new Error(task.stage==='Cancelled'?'Cancelled.':task.error);
  return task;
}
$('#export-history').onclick=run(async()=>{
  historyBusy(true);
  try{
    const task=await followHistoryTask(await api('/library/export','POST'));
    const href=`/api/library/tasks/${task.id}/file`;
    const link=el('a');link.href=href;link.download='';document.body.append(link);link.click();link.remove();
    $('#history-download').href=href;$('#history-download').download='';$('#history-download').hidden=false;
    const c=task.result;
    const what=`${count(c.jobs,'job','jobs')}, ${count(c.assets,'gallery item','gallery items')}, ${count(c.presets,'preset','presets')}`;
    notice(c.complete
      ?`Archive ready and checked (${what}); download started. Make sure your browser finished saving it, then use Verify a backup… on the saved file before relying on it.`
      :`Archive ready but INCOMPLETE (${what}): these files were already missing from disk and are not in it: ${c.missing.join(', ')}. Download started.`);
  }finally{historyBusy(false);}
});
$('#import-history').onclick=()=>$('#import-history-file').click();
// The upload uses XMLHttpRequest, the one browser API that reports upload progress.
function uploadHistory(file,path='/api/library/import'){
  return new Promise((resolve,reject)=>{
    const xhr=new XMLHttpRequest();historyUpload=xhr;
    xhr.open('POST',path);xhr.setRequestHeader('X-PixAnvil','local');
    xhr.upload.onprogress=e=>showHistoryProgress('Uploading',e.loaded,e.total,`${(e.loaded/1e6).toFixed(0)} of ${(e.total/1e6).toFixed(0)} MB`);
    xhr.onload=()=>{
      historyUpload=null;
      let data={};try{data=JSON.parse(xhr.responseText);}catch{}
      if(xhr.status>=200&&xhr.status<300)resolve(data);else reject(new Error(typeof data.detail==='string'?data.detail:'The upload failed.'));
    };
    xhr.onerror=()=>{historyUpload=null;reject(new Error('The upload failed.'));};
    xhr.onabort=()=>{historyUpload=null;reject(new Error('Cancelled.'));};
    const form=new FormData();form.append('file',file);xhr.send(form);
  });
}
$('#import-history-file').onchange=run(async()=>{
  const file=$('#import-history-file').files[0];$('#import-history-file').value='';
  if(!file)return;
  historyBusy(true);
  try{
    const r=(await followHistoryTask(await uploadHistory(file))).result;
    const line=(label,c)=>`${label}: ${count(c.jobs,'job','jobs')}, ${count(c.assets,'gallery item','gallery items')}, ${count(c.presets,'preset','presets')}, ${count(c.inputs,'source image','source images')}`;
    const body=[el('p','',line('Added',r.added)),el('p','muted',line('Already here, skipped',r.skipped))];
    const ch=r.chains;
    if(ch.copy+ch.overwrite+ch.skip)body.push(el('p','',`Saved chains that differed from yours: ${ch.copy} kept as copies, ${ch.overwrite} replaced, ${ch.skip} left out.`));
    const gr=r.groups||{overwrite:0,skip:0};
    if(gr.overwrite+gr.skip)body.push(el('p','',`Groups that differed from yours: ${gr.overwrite} replaced, ${gr.skip} kept as yours.`));
    for(const note of r.group_notes||[])body.push(el('p','',note));
    if(r.replaced.length)body.push(el('p','',`${count(r.replaced.length,'file was','files were')} already in the library with different contents; ${r.replaced.length===1?'it was':'they were'} moved aside (${r.replaced.map(x=>x.kept_as).join(', ')}) and the archived ${r.replaced.length===1?'copy':'copies'} written.`));
    if(r.unavailable.length)body.push(el('p','',`${count(r.unavailable.length,'gallery item was','gallery items were')} missing from the export, so ${r.unavailable.length===1?'it was':'they were'} not added.`));
    const from=r.settings||{};
    body.push(el('p','field-note',`Exported ${r.exported?new Date(r.exported).toLocaleString():'at an unknown time'}${from.library?` from the library ${from.library}`:''}${from.comfy_url?`, rendering on ${from.comfy_url}`:''}. Your own settings are unchanged.`));
    $('#history-result-eyebrow').textContent='HISTORY IMPORTED';$('#history-result-title').textContent='Merged into your library.';
    $('#history-result-body').replaceChildren(...body);$('#history-result').showModal();
    await Promise.all([refreshGallery(),refreshJobs(),refreshPresets()]);
  }finally{historyBusy(false);}
});
$('#cancel-history').onclick=run(async()=>{
  if(historyUpload){historyUpload.abort();return;}
  if(historyTask)await api(`/library/tasks/${historyTask.id}/cancel`,'POST');
});
$('#close-history-result').onclick=()=>$('#history-result').close();

// The choice for each saved chain that is both here and in an imported zip, with different steps or names.
// Resolves to {chain id: 'copy' | 'overwrite' | 'skip'}, or null when the import is cancelled.
function askChainChoices(conflicts){
  const when=t=>t?new Date(t).toLocaleString():'at an unknown time';
  const picks=conflicts.map(c=>{
    const group=c.kind==='group',noun=group?['image','images']:['step','steps'];
    const pick=el('select');pick.setAttribute('aria-label',`What to do with ${group?'group':'chain'} ${c.local.name}`);
    // A group cannot be kept twice (an image is in one group at most), so groups offer replace or keep.
    const options=[...(group?[]:[['copy','Keep both (the export\'s as a copy)']]),['overwrite','Use the export\'s (replaces mine)'],['skip','Keep mine (leave the export\'s out)']];
    for(const [value,text] of options){const o=el('option','',text);o.value=value;pick.append(o);}
    if(group)pick.value='skip';
    const row=el('div','conflict-row'),about=el('div');
    about.append(el('strong','',(group?'Group: ':'Chain: ')+(c.local.name===c.incoming.name?c.local.name:`${c.local.name} / ${c.incoming.name}`)),
      el('small','',`Mine: ${c.local.name}, ${count(c.local.steps,...noun)}, saved ${when(c.local.updated)}`),
      el('small','',`In the export: ${c.incoming.name}, ${count(c.incoming.steps,...noun)}, saved ${when(c.incoming.updated)}`));
    row.append(about,pick);return {id:c.id,pick,row};
  });
  $('#chain-conflict-list').replaceChildren(...picks.map(p=>p.row));
  // Set all leaves a group alone when the choice is one groups do not have (keep both).
  document.querySelectorAll('#chain-conflicts [data-all]').forEach(b=>b.onclick=()=>picks.forEach(p=>{if([...p.pick.options].some(o=>o.value===b.dataset.all))p.pick.value=b.dataset.all;}));
  return new Promise(resolve=>{
    const dialog=$('#chain-conflicts');
    const finish=value=>{dialog.onclose=null;if(dialog.open)dialog.close();resolve(value);};
    $('#confirm-conflicts').onclick=()=>finish(Object.fromEntries(picks.map(p=>[p.id,p.pick.value])));
    $('#cancel-conflicts').onclick=()=>finish(null);
    dialog.onclose=()=>finish(null);
    dialog.showModal();
  });
}

// Verify a backup: the import's checks plus reading every file, without writing anything.
$('#verify-history').onclick=()=>$('#verify-history-file').click();
$('#verify-history-file').onchange=run(async()=>{
  const file=$('#verify-history-file').files[0];$('#verify-history-file').value='';
  if(!file)return;
  historyBusy(true);
  try{
    let task;
    try{task=await followHistoryTask(await uploadHistory(file,'/api/library/verify'));}
    catch(error){
      $('#history-result-eyebrow').textContent='BACKUP CHECKED';$('#history-result-title').textContent='This backup has a problem.';
      $('#history-result-body').replaceChildren(el('p','',error.message),el('p','field-note','Do not rely on this zip. Export again and verify the new one.'));
      $('#history-result').showModal();return;
    }
    const r=task.result,c=r.counts,w=r.would_add;
    const body=[el('p','',`Every file in ${file.name} was read and is intact: ${count(c.jobs||0,'job','jobs')}, ${count(c.assets||0,'gallery item','gallery items')}, ${count(c.presets||0,'preset','presets')}.`)];
    if(r.missing.length)body.push(el('p','',`It is incomplete: ${count(r.missing.length,'file was','files were')} already missing from disk when it was made (${r.missing.join(', ')}).`));
    body.push(el('p','muted',`Importing it here would add ${count(w.jobs,'job','jobs')}, ${count(w.assets,'gallery item','gallery items')}, ${count(w.presets,'preset','presets')} and ${count(w.inputs,'source image','source images')}`+
      (r.would_replace.length?`, and set aside ${count(r.would_replace.length,'different file','different files')} already in the library`:'')+
      (r.changed_chains?`; ${count(r.changed_chains,'saved chain differs','saved chains differ')} from yours and would be asked about`:'')+
      (r.changed_groups?`; ${count(r.changed_groups,'group differs','groups differ')} from yours and would be asked about`:'')+'.'));
    body.push(el('p','field-note',`Exported ${r.exported?new Date(r.exported).toLocaleString():'at an unknown time'}${r.settings?.library?` from the library ${r.settings.library}`:''}. Nothing was imported or changed.`));
    $('#history-result-eyebrow').textContent='BACKUP CHECKED';$('#history-result-title').textContent=r.missing.length?'Readable, but incomplete.':'This backup is complete and intact.';
    $('#history-result-body').replaceChildren(...body);$('#history-result').showModal();
  }finally{historyBusy(false);}
});

// ---- Unviewed results: a job's results start unseen, and count as seen once opened, played or shown on Activity. ----
async function refreshUnseen(){unseen=await api('/assets/unseen');showUnseen();}
function showUnseen(){
  for(const [name,n,what] of [['gallery',unseen.total,'result'],['branches',unseen.clips,'clip']]){
    const nav=document.querySelector(`.nav[data-tab="${name}"]`);
    let badge=nav.querySelector('.new-count');
    if(!badge){badge=el('b','new-count');nav.querySelector('kbd').before(badge);}
    badge.hidden=!n;badge.textContent=n;badge.title=`${count(n,'new '+what,'new '+what+'s')} not viewed yet`;
  }
  $('#mark-all-seen').hidden=!unseen.total;
}
// Marks items (gallery items or Branches clips) as viewed. Items already seen are skipped, so this costs nothing
// when it is called on every play.
function markSeen(items){
  const fresh=items.filter(item=>item&&!item.seen);
  if(!fresh.length)return;
  for(const item of fresh){
    item.seen=true;
    // A take and its pieces are one result: viewing any of them views all.
    const whole=item.piece?.clip||item.id;
    for(const p of branchPairs.values())for(const c of p.takes)if(c.id===whole||c.piece?.clip===whole)c.seen=true;
    const card=document.querySelector(`#gallery-grid .card:not(.stack)[data-asset-id="${CSS.escape(item.id)}"]`);
    if(card){card.classList.remove('unseen');card.querySelector('.new-badge')?.remove();}
  }
  updateBranchLabels();
  run(async()=>{unseen=await api('/assets/seen','POST',{ids:fresh.map(item=>item.piece?.clip||item.id)});showUnseen();})();
}
$('#mark-all-seen').onclick=run(async()=>{
  unseen=await api('/assets/seen','POST',{all:true});showUnseen();
  for(const clip of clipById.values())clip.seen=true;
  updateBranchLabels();
  await refreshGallery();
});

// ---- Splits: a take split at a frame keeps the take and adds two pieces through the frame's image (_plans/branches.md). ----
// The frame a player shows, counted in its take's file from 0: what Split here and the from-here buttons use.
function playerFrame(video,clip){return Math.max(0,Math.floor(video.currentTime*clip.fps+1e-6));}
// A piece's first and last frames are its range's; a whole take's, the file's.
function firstFrame(clip){return clip.piece?clip.piece.start_frame:0;}
function lastFrame(video,clip){return clip.piece?clip.piece.end_frame-1:Math.max(0,Math.round((video.duration||0)*clip.fps)-1);}
// Steps one frame, pausing first, within the clip (a piece's own frames). Aims at the middle of the frame so the browser
// shows that frame and no other.
function stepFrame(video,clip,by){
  video.pause();
  const n=Math.min(Math.max(playerFrame(video,clip)+by,firstFrame(clip)),lastFrame(video,clip));
  video.currentTime=(n+.5)/clip.fps;
}
// Keys that step one frame: the arrows in the Branches player, and comma and period in every video viewer.
const FRAME_KEYS={ArrowLeft:-1,ArrowRight:1,',':-1,'.':1};
document.addEventListener('keydown',e=>{
  if(!(e.key in FRAME_KEYS)||!frameClip||$('#branches').hidden||document.querySelector('dialog[open]'))return;
  if(e.target.closest?.('input,textarea,select')||e.ctrlKey||e.metaKey||e.altKey)return;
  const video=$('#branch-preview video');if(!video)return;
  e.preventDefault();e.stopPropagation();stepFrame(video,frameClip,FRAME_KEYS[e.key]);
},true);
// A playing take gets a frame strip laid over the top of its player (the frame showing, with buttons to step one
// frame), and, under the player, what to make from that frame. Each action splits the take there first (splitting at
// the same frame again finds the same image).
function fromHere(take,video){
  const box=el('div','from-here'),bar=el('div','frame-steps'),text=el('span');
  const show=()=>{text.textContent=`Frame ${playerFrame(video,take)} of ${lastFrame(video,take)||'…'} · ${video.currentTime.toFixed(2)} s`;};
  for(const event of ['timeupdate','seeked','loadedmetadata','pause'])video.addEventListener(event,show);
  const back=el('button','','‹'),next=el('button','','›');
  back.type=next.type='button';
  back.title='Pause and step back one frame (left arrow or comma key)';next.title='Pause and step forward one frame (right arrow or period key)';
  back.setAttribute('aria-label',back.title);next.setAttribute('aria-label',next.title);
  back.onclick=()=>stepFrame(video,take,-1);next.onclick=()=>stepFrame(video,take,1);
  bar.append(back,text,next);show();
  const paused=()=>bar.classList.toggle('paused',video.paused);
  for(const event of ['play','pause'])video.addEventListener(event,paused);
  video.after(bar);
  const split=async()=>{
    video.pause();
    const asset=await api('/branches/splits','POST',{clip_id:take.piece?.clip||take.id,frame:playerFrame(video,take)});
    branchSignature='';await branchTask(()=>loadTree(branchOpenId));
    return asset;
  };
  const grid=el('div','branch-grid three');
  grid.append(actionButton('← Backward',async()=>extendBackwards(await split()),'Split this take at the frame showing and make a clip that ends on that frame: Generate opens with it as the end image'),
    actionButton('↻ Loop',async()=>{const asset=await split();await generateBetween(asset.id,asset.id,take);},'Split this take at the frame showing and make a clip that starts and ends on that frame: Generate opens with it as both images'),
    actionButton('Forward →',async()=>startImageTool('img2vid',await split()),'Split this take at the frame showing and make a clip that starts from that frame: Generate opens with it as the start image'));
  const cut=actionButton('✂ Split here',async()=>{const asset=await split();showBranchNode(branchNode(asset.id));},
    'Split this take at the frame showing: the take is kept, and the frame becomes an image with the two pieces of the take through it, each a take set of its own');
  cut.classList.add('wide-button');
  box.append(el('span','eyebrow','EXTEND SHOT FROM CURRENT FRAME'),grid,cut);
  return box;
}

// ---- The spark: a dot riding the playing connection at the playhead's share of the clip (_plans/branches.md, Splits). ----
// Pressing it pauses the clip. Dragging it builds from the frame showing: drop on an image's left side for a clip from
// that frame to the image, on its right side for a clip from the image to that frame, on a ghost Extend image to
// extend backward or forward, or on empty space to cancel. Anything built splits the take at that frame first.
function visibleBranchVideo(){return [...document.querySelectorAll('#branch-preview video')].find(v=>!v.hidden);}
// How far through a clip a player is, 0 to 1: through its range for a piece, through the file otherwise.
function playFraction(video,clip){
  const p=clip.piece,span=p?p.end-p.start:video.duration;
  if(!span)return 0;
  return Math.min(1,Math.max(0,(video.currentTime-(p?p.start:0))/span));
}
// A point a share t along a connection as drawn: straight, or a curve through Cytoscape's control points.
function edgePoint(edge,t){
  let level=[edge.sourceEndpoint(),...(edge.controlPoints()||[]),edge.targetEndpoint()].map(p=>({x:p.x,y:p.y}));
  while(level.length>1)level=level.slice(1).map((p,i)=>({x:level[i].x+(p.x-level[i].x)*t,y:level[i].y+(p.y-level[i].y)*t}));
  return level[0];
}
// The lines a connection is drawn as, in travel order: its own line; through an expanded group's port, the outside
// piece then the inside piece (for an input) or the inside piece then the outside piece (for an output); or, for a
// collapsed group, its stand-in.
function sparkPath(pairId){
  const parts=pairEdges(pairId).toArray();
  if(!parts.length)return [];
  // Put the pieces in order, from the one nothing leads into.
  const path=[];
  let next=parts.find(e=>!parts.some(o=>o!==e&&o.target().same(e.source())))||parts[0];
  while(next&&!path.includes(next)){path.push(next);const end=next.target();next=parts.find(o=>!path.includes(o)&&o.source().same(end));}
  // A line shared by several connections (an outside image to its port) carries only one of them; join it on where
  // the path stops at a port.
  const first=path[0].source(),last=path.at(-1).target();
  const into=first.hasClass('group-port')?first.connectedEdges('.outer').filter(e=>e.target().same(first)).first():null;
  const out=last.hasClass('group-port')?last.connectedEdges('.outer').filter(e=>e.source().same(last)).first():null;
  if(into?.nonempty()&&!path.includes(into))path.unshift(into);
  if(out?.nonempty()&&!path.includes(out))path.push(out);
  return path;
}
// The length of a line as drawn, measured along it.
function edgeLength(edge){
  let length=0,last=edgePoint(edge,0);
  for(let i=1;i<=16;i++){const p=edgePoint(edge,i/16);length+=Math.hypot(p.x-last.x,p.y-last.y);last=p;}
  return length;
}
// A point a share t along several lines taken as one, by length.
function pathPoint(path,t){
  const lengths=path.map(edgeLength),total=lengths.reduce((a,b)=>a+b,0);
  let left=t*total;
  for(const [i,edge] of path.entries()){
    if(left<=lengths[i]||i===path.length-1)return edgePoint(edge,lengths[i]?Math.min(1,left/lengths[i]):0);
    left-=lengths[i];
  }
}
function moveSpark(){
  requestAnimationFrame(moveSpark);
  if(!cy)return;
  const spark=cy.getElementById('spark'),video=visibleBranchVideo();
  const path=chainPlaying?sparkPath(chainPlaying):[];
  if($('#branches').hidden||!sparkClip||!path.length||!video){if(spark.nonempty()&&!sparkDrag)cy.remove(spark);return;}
  if(sparkDrag)return;
  const at=pathPoint(path,playFraction(video,sparkClip));
  if(spark.empty())cy.add({group:'nodes',data:{id:'spark'},classes:'spark',position:at,grabbable:false,selectable:false});
  else spark.position(at);
}
requestAnimationFrame(moveSpark);
function overSpark(event){
  const spark=cy?.getElementById('spark');
  if(!spark?.nonempty())return false;
  const pos=graphPosition(event),at=spark.position();
  return Math.hypot(pos.x-at.x,pos.y-at.y)*cy.zoom()<=12;
}
// Runs before Cytoscape sees the press. Returns whether the press was on the spark.
function startSparkDrag(event){
  if(!cy||builder||event.button!==0||!sparkClip?.fps||!overSpark(event))return false;
  const video=visibleBranchVideo();if(!video)return false;
  video.pause();
  cy.userPanningEnabled(false);cy.boxSelectionEnabled(false);
  sparkPressed=true;
  sparkDrag={start:graphPosition(event),active:false,target:null,clip:sparkClip,frame:playerFrame(video,sparkClip)};
  return true;
}
// Where the two ghost Extend images go: either side of the spark, a row above it, or below when that is taken.
function sparkGhostPositions(at){
  const free=(x,y)=>!cy.nodes('.image, .virtual, .pending, .missing').some(n=>{const p=n.position();return Math.abs(p.x-x)<NODE_W+10&&Math.abs(p.y-y)<NODE_H+10;});
  const dx=NODE_W*.75;
  for(const dy of [-ROW,ROW,-2*ROW,2*ROW,-3*ROW])if(free(at.x-dx,at.y+dy)&&free(at.x+dx,at.y+dy))return [{x:at.x-dx,y:at.y+dy},{x:at.x+dx,y:at.y+dy}];
  return [{x:at.x-dx,y:at.y-4*ROW},{x:at.x+dx,y:at.y-4*ROW}];
}
function moveSparkDrag(pos){
  const drag=sparkDrag;
  if(!drag.active){
    if(Math.hypot(pos.x-drag.start.x,pos.y-drag.start.y)*cy.zoom()<6)return;
    drag.active=true;
    cy.add({group:'nodes',data:{id:'drag-end'},classes:'drag-end',position:{...pos},grabbable:false,selectable:false});
    cy.add({group:'edges',data:{id:'drag-line',source:'spark',target:'drag-end'},classes:'drag-line',selectable:false});
    const offset=(NODE_W-NODE_W*SIDE)/2;
    for(const n of branchTree.nodes.filter(n=>canConnect(n)&&cy.getElementById(n.id).nonempty())){
      const at=cy.getElementById(n.id).position();
      for(const side of ['left','right'])
        cy.add({group:'nodes',data:{id:`drop:${n.id}:${side}`,label:''},classes:'drop-zone both',grabbable:false,selectable:false,
          position:{x:at.x+offset*(side==='right'?1:-1),y:at.y}});
    }
    const [back,forward]=sparkGhostPositions(cy.getElementById('spark').position());
    cy.add({group:'nodes',data:{id:'ghost-back',label:'← Extend backward'},classes:'extend-ghost',position:back,grabbable:false,selectable:false});
    cy.add({group:'nodes',data:{id:'ghost-forward',label:'Extend forward →'},classes:'extend-ghost',position:forward,grabbable:false,selectable:false});
    $('#branch-graph').style.cursor='grabbing';
  }
  cy.getElementById('drag-end').position({...pos});
  const inside=id=>{const at=cy.getElementById(id).position();return Math.abs(pos.x-at.x)<=NODE_W/2&&Math.abs(pos.y-at.y)<=NODE_H/2;};
  const over=imageNodeAt(pos);
  drag.target=inside('ghost-back')?'back':inside('ghost-forward')?'forward':
    over&&canConnect(branchNode(over.id()))?{image:over.id(),side:pos.x>over.position().x?'right':'left'}:null;
  const zone=drag.target?.image?`drop:${drag.target.image}:${drag.target.side}`:'';
  cy.nodes('.drop-zone').forEach(z=>z.toggleClass('hover',z.id()===zone));
  cy.getElementById('ghost-back').toggleClass('hover',drag.target==='back');
  cy.getElementById('ghost-forward').toggleClass('hover',drag.target==='forward');
}
function endSparkDrag(){
  const drag=sparkDrag;sparkDrag=null;
  cy.remove('.drag-line, .drag-end, .drop-zone, .extend-ghost');
  cy.userPanningEnabled(true);cy.boxSelectionEnabled(true);
  $('#branch-graph').style.cursor='';
  // The tap Cytoscape sends after this release must not open the line under the spark and restart the clip.
  setTimeout(()=>{sparkPressed=false;},0);
  return drag;
}
async function dropSparkDrag(){
  const drag=endSparkDrag();
  // A press without a drag only pauses; released on empty space, nothing happens.
  if(!drag.active||!drag.target)return;
  const asset=await api('/branches/splits','POST',{clip_id:drag.clip.piece?.clip||drag.clip.id,frame:drag.frame});
  branchSignature='';await branchTask(()=>loadTree(branchOpenId));
  if(drag.target==='forward')return startImageTool('img2vid',asset);
  if(drag.target==='back')return extendBackwards(asset);
  // A left side is where a clip arrives at an image, a right side where one leaves it.
  const {image,side}=drag.target;
  return side==='left'?generateBetween(asset.id,image,drag.clip):generateBetween(image,asset.id,drag.clip);
}

// ---- Frames from a clip in the Gallery viewer: Save frame N (an image of its own) and Split at frame N (Branches). ----
// The buttons name the frame showing, so the frame saved is the one seen. Results show under the buttons, because the
// page's notice is behind the viewer.
// Frame numbers use the frame rate read from the file (the recipe's can differ), fetched when the clip opens.
const fullVideo=$('#full-video');
let viewerFps=0,viewerFpsReady=Promise.resolve();
function viewerFrame(){return Math.max(0,Math.floor(fullVideo.currentTime*viewerFps+1e-6));}
function showFrameButtons(a){
  const usable=isVideo(a)&&!!a.recipe.fps;
  viewerFps=usable?a.recipe.fps:0;
  $('#still-image').hidden=!usable;$('#split-image').hidden=true;$('#viewer-status').hidden=true;
  if(usable)viewerFpsReady=api(`/assets/${a.id}/frames`).then(info=>{if(selected?.id===a.id){viewerFps=info.fps;labelFrameButtons();}}).catch(()=>{});
  labelFrameButtons();
}
function labelFrameButtons(){
  if(!selected||!isVideo(selected))return;
  const n=viewerFrame();
  $('#still-image').textContent=`Save frame ${n}`;$('#split-image').textContent=`✂ Split at frame ${n}`;
}
for(const event of ['timeupdate','seeked','loadedmetadata','pause'])fullVideo.addEventListener(event,labelFrameButtons);
function viewerStatus(text){$('#viewer-status').textContent=text;$('#viewer-status').hidden=!text;}
async function frameAction(work){
  fullVideo.pause();
  await viewerFpsReady;
  try{viewerStatus(await work(viewerFrame()));}catch(e){viewerStatus(e.message);}
}
$('#still-image').onclick=()=>frameAction(async n=>{
  await api(`/assets/${selected.id}/frames`,'POST',{frame:n});refreshGallery();
  return `Frame ${n} saved to the gallery as an image.`;
});
$('#split-image').onclick=()=>frameAction(async n=>{
  await api('/branches/splits','POST',{clip_id:selected.id,frame:n});refreshGallery();
  return `Split at frame ${n}: Branches now shows the frame as an image with the clip's two pieces through it.`;
});

// ---- Groups (Nuke-style, _plans/branches.md): a box of its own size, or one block with a port per outside image. ----
const GROUP_PAD=22,GROUP_CAPTION=20,PORT_ROW=20,PORT_GAP=28,GROUP_HANDLE=10,GROUP_TITLE=22;
// Drawn as a block: collapsed, and not opened by the chain builder (which opens a group only when the chain goes into it).
function groupCollapsed(g){return g.collapsed&&!builder?.opened.has(g.id);}
// The collapsed group (as drawn) an image is folded into, if any.
function collapsedGroupOf(nodeId){return (branchTree?.groups||[]).find(g=>groupCollapsed(g)&&g.members.includes(nodeId));}
// Opens collapsed groups for the chain builder only (nothing saved changes) and redraws; they fold back when it closes.
function openForBuilder(groupIds){
  const fresh=groupIds.filter(id=>!builder.opened.has(id));
  if(!fresh.length)return;
  for(const id of fresh)builder.opened.add(id);
  branchTask(()=>drawTree(branchTree,false));
}
// A box fitted around images, with room for their captions and the group's name: a new group's box, or one forgotten
// (Tidy layout). After that the box keeps the size it is given.
function fittedBox(memberIds,positions){
  const xs=memberIds.map(id=>positions[id]?.x).filter(Number.isFinite),ys=memberIds.map(id=>positions[id]?.y).filter(Number.isFinite);
  if(!xs.length)return null;
  return {left:Math.min(...xs)-NODE_W/2-GROUP_PAD,right:Math.max(...xs)+NODE_W/2+GROUP_PAD,
    top:Math.min(...ys)-NODE_H/2-GROUP_PAD-GROUP_CAPTION,bottom:Math.max(...ys)+NODE_H/2+GROUP_PAD+GROUP_CAPTION};
}
function portName(g,port){return port.name||nodeName(port.node);}
// Port heights, centred on y in their order: the same on a box's sides and a block's.
function portYs(n,y,gap){return Array.from({length:n},(_,i)=>y+(i-(n-1)/2)*gap);}
function blockHeight(g){return Math.max(NODE_H,Math.max(g.inputs.length,g.outputs.length,1)*PORT_ROW+28);}
function moveBox(b,d){return {left:b.left+d.x,right:b.right+d.x,top:b.top+d.y,bottom:b.bottom+d.y};}
// The connections between an outside image and a group's members, one direction.
function crossing(g,port,dir){
  return [...branchPairs.values()].filter(p=>dir==='in'?p.source===port.node&&g.members.includes(p.target)&&!g.members.includes(p.source)
    :p.target===port.node&&g.members.includes(p.source)&&!g.members.includes(p.target));
}
// The parts of an expanded group drawn around its members: the box, its name tag (dragged to move the group), a thin
// handle along each side (dragged to resize it) and the port dots, all placed from the box.
function groupChrome(g,b){
  const w=b.right-b.left,h=b.bottom-b.top,cx=b.left+w/2,cy_=b.top+h/2,parts=[];
  parts.push({id:'gbox:'+g.id,classes:'group-box',position:{x:cx,y:cy_},data:{w,h}});
  // The title bar spans the top inside the side handles; it is the group's handle for moving.
  parts.push({id:'glabel:'+g.id,classes:'group-label',position:{x:cx,y:b.top+GROUP_HANDLE/2+GROUP_TITLE/2},data:{label:g.name,group:g.id,w:Math.max(w-2*GROUP_HANDLE,20)},grabbable:true});
  for(const [side,x,y,hw,hh] of [['left',b.left,cy_,GROUP_HANDLE,h],['right',b.right,cy_,GROUP_HANDLE,h],['top',cx,b.top,w,GROUP_HANDLE],['bottom',cx,b.bottom,w,GROUP_HANDLE]])
    parts.push({id:`gside:${g.id}:${side}`,classes:'group-handle '+side,position:{x,y},data:{w:hw,h:hh,group:g.id,side},grabbable:true});
  portYs(g.inputs.length,cy_,PORT_GAP).forEach((y,i)=>parts.push({id:`gport:${g.id}:in:${g.inputs[i].node}`,classes:'group-port',position:{x:b.left,y},data:{}}));
  portYs(g.outputs.length,cy_,PORT_GAP).forEach((y,i)=>parts.push({id:`gport:${g.id}:out:${g.outputs[i].node}`,classes:'group-port',position:{x:b.right,y},data:{}}));
  return parts;
}
// What groups add to the drawing: boxes or blocks and their ports, the connections drawn broken through ports, and the
// images and connections not drawn as they are. Collapsing moves no other image; expanding pushes images out of the
// box's way for real (pushOutOfBoxes), so what is drawn is always where things are saved.
function groupLayout(tree,positions){
  const groups=tree.groups||[],elements=[],edges=[],hidden=new Set(),hiddenPairs=new Set();
  for(const g of groups)if(groupCollapsed(g))for(const id of g.members)hidden.add(id);
  groupBoxes=[];blockBoxes=[];
  const node=(part,selectable=false)=>({group:'nodes',data:{id:part.id,...part.data},classes:part.classes,position:part.position,grabbable:!!part.grabbable,selectable});
  // A connection between two groups runs from the source group's output port to the target group's input port: the
  // images themselves may be folded away. It is added once, by the source group; the target group draws only its inside.
  const groupOf=new Map();
  for(const g of groups)if(g.box||fittedBox(g.members,positions))for(const id of g.members)groupOf.set(id,g);
  const between=(from,to,p)=>({group:'edges',classes:'stand-in '+(groupCollapsed(from)&&groupCollapsed(to)?'':'outer ')+pairStateClasses(p),
    data:{id:'gcross:'+p.id,pair:p.id,label:groupCollapsed(from)&&groupCollapsed(to)?pairCaption(p):'',
      source:`gport:${from.id}:out:${p.target}`,target:`gport:${to.id}:in:${p.source}`}});
  for(const g of groups){
    const saved=g.box||fittedBox(g.members,positions);if(!saved)continue;
    for(const p of branchPairs.values())if(g.members.includes(p.source)||g.members.includes(p.target)){
      // Inside a collapsed group everything is folded away; for an expanded one only connections crossing the box
      // are redrawn, broken through their ports.
      if(groupCollapsed(g)||!(g.members.includes(p.source)&&g.members.includes(p.target)))hiddenPairs.add(p.id);
    }
    const b=saved;
    if(groupCollapsed(g)){
      const h=blockHeight(g),x=b.left+NODE_W/2,y=(b.top+b.bottom)/2;
      elements.push({...node({id:'gblock:'+g.id,classes:'group-block',position:{x,y},data:{label:`${g.name} · ${count(g.members.length,'image','images')}`,group:g.id,h}},true),grabbable:true});
      blockBoxes.push({id:g.id,saved});
      for(const [list,dir,px] of [[g.inputs,'in',x-NODE_W/2],[g.outputs,'out',x+NODE_W/2]])
        portYs(list.length,y+8,PORT_ROW).forEach((py,i)=>{
          const port=list[i],id=`gport:${g.id}:${dir}:${port.node}`,pairs=crossing(g,port,dir),other=groupOf.get(port.node);
          elements.push(node({id,classes:'group-port labelled '+dir,position:{x:px,y:py},data:{label:portName(g,port)}}));
          if(other){if(dir==='out')for(const p of pairs)edges.push(between(g,other,p));return;}
          // One line per outside image; it opens the real connection (the first, if it joins several members).
          if(pairs.length)edges.push({group:'edges',classes:'stand-in '+(pairs.length>1?'outer ':'')+pairStateClasses(pairs[0]),
            data:{id:`gedge:${g.id}:${dir}:${port.node}`,pair:pairs[0].id,label:pairs.length>1?'':pairCaption(pairs[0]),
              source:dir==='in'?port.node:id,target:dir==='in'?id:port.node}});
        });
      continue;
    }
    elements.push(...groupChrome(g,b).map(part=>node(part)));
    groupBoxes.push({id:g.id,members:new Set(g.members),...b});
    // Broken lines: outside image to its port, then port to each member it reaches.
    for(const [list,dir] of [[g.inputs,'in'],[g.outputs,'out']])for(const port of list){
      const id=`gport:${g.id}:${dir}:${port.node}`,pairs=crossing(g,port,dir),other=groupOf.get(port.node);
      if(!pairs.length)continue;
      if(!other)edges.push({group:'edges',classes:'stand-in outer '+pairStateClasses(pairs[0]),data:{id:`gedge:${g.id}:${dir}:${port.node}`,pair:pairs[0].id,label:'',
        source:dir==='in'?port.node:id,target:dir==='in'?id:port.node}});
      else if(dir==='out')for(const p of pairs)edges.push(between(g,other,p));
      for(const p of pairs)edges.push({group:'edges',classes:'inner '+pairStateClasses(p),data:{id:`gseg:${g.id}:${p.id}`,pair:p.id,label:pairCaption(p),
        source:dir==='in'?id:p.source,target:dir==='in'?p.target:id}});
    }
  }
  // Anything left pointing at an image that is not drawn (in a collapsed group with no place to draw it) is dropped.
  const drawn=new Set([...tree.nodes.filter(n=>!hidden.has(n.id)).map(n=>n.id),...elements.map(e=>e.data.id)]);
  return {elements,edges:edges.filter(e=>drawn.has(e.data.source)&&drawn.has(e.data.target)),hidden,hiddenPairs,moved:pushOutOfBoxes(tree,positions,groups,hidden)};
}
// An expanded box makes room: any image (not in a group) overlapping it is pushed right until clear of it, and any image
// a pushed one would land on is pushed along, left to right. The pushes are real moves: `positions` is updated and the
// moved images are returned, to be saved.
function pushOutOfBoxes(tree,positions,groups,hidden){
  const moves={};
  const free=tree.nodes.filter(n=>!hidden.has(n.id)&&positions[n.id]&&!groups.some(g=>g.members.includes(n.id)));
  const at=n=>positions[n.id];
  // Whether an image at p overlaps a rectangle r.
  const hits=(p,r)=>p.x+NODE_W/2>r.left&&p.x-NODE_W/2<r.right&&p.y+NODE_H/2>r.top&&p.y-NODE_H/2<r.bottom;
  const blocked=groupBoxes.map(b=>({left:b.left,right:b.right,top:b.top,bottom:b.bottom}));
  if(!blocked.length)return moves;
  for(const n of free.slice().sort((a,b)=>at(a).x-at(b).x)){
    const p=at(n);let moved=0;
    // Pushing clear of one rectangle can land on another, so check again until clear.
    for(let again=true,guard=0;again&&guard<50;guard++){
      again=false;
      for(const r of blocked)if(hits({x:p.x+moved,y:p.y},r)){moved=r.right+NODE_W/2+16-p.x;again=true;}
    }
    if(!moved)continue;
    const x=p.x+moved;
    moves[n.id]=positions[n.id]={x,y:p.y};
    blocked.push({left:x-NODE_W/2,right:x+NODE_W/2,top:p.y-NODE_H/2,bottom:p.y+NODE_H/2});
  }
  return moves;
}
// Expanded groups' boxes as last drawn, used while dragging.
let groupBoxes=[];
// Collapsed groups' saved boxes, for dragging a block.
let blockBoxes=[];
function boxAt(pos){return groupBoxes.find(b=>pos.x>=b.left&&pos.x<=b.right&&pos.y>=b.top&&pos.y<=b.bottom);}
function showGroupDrop(node){
  if(!cy||node.data('group'))return;
  const pos=node.position(),over=boxAt(pos),onto=over?null:blockAt(pos);
  for(const b of groupBoxes){
    const box=cy.getElementById('gbox:'+b.id),member=b.members.has(node.id());
    box.toggleClass('will-join',!member&&over===b);box.toggleClass('will-leave',member&&over!==b);
  }
  for(const b of blockBoxes)cy.getElementById('gblock:'+b.id).toggleClass('will-join',onto===b);
}
// The collapsed block under a point, if any.
function blockAt(pos){
  return blockBoxes.find(b=>{const r=cy.getElementById('gblock:'+b.id).boundingBox({includeLabels:false});return pos.x>=r.x1&&pos.x<=r.x2&&pos.y>=r.y1&&pos.y<=r.y2;});
}
// Where an image dropped on a collapsed block goes inside its box: the first free image-sized cell, left to right and
// top to bottom; when there is none the box grows downward to make one. Returns the place and the box to save.
function placeInBox(box,taken){
  const left=box.left+GROUP_PAD+NODE_W/2,top=box.top+GROUP_HANDLE+GROUP_TITLE+NODE_H/2+12,stepX=NODE_W+40,stepY=NODE_H+GROUP_CAPTION+16;
  const free=p=>!taken.some(q=>Math.abs(q.x-p.x)<NODE_W+20&&Math.abs(q.y-p.y)<NODE_H+GROUP_CAPTION);
  for(let y=top;y+NODE_H/2+GROUP_CAPTION<=box.bottom-8;y+=stepY)
    for(let x=left;x+NODE_W/2<=box.right-GROUP_PAD;x+=stepX)if(free({x,y}))return {at:{x,y},box};
  const at={x:left,y:box.bottom+NODE_H/2+8};
  return {at,box:{...box,bottom:at.y+NODE_H/2+GROUP_CAPTION+GROUP_PAD}};
}
// After an image is dropped: inside a box it joins that group; a member dropped outside its box leaves.
async function dropIntoGroups(node){
  cy.nodes('.group-box, .group-block').removeClass('will-join will-leave');
  const id=node.id(),over=boxAt(node.position()),from=groupBoxes.find(b=>b.members.has(id));
  if(!branchTree.nodes.some(n=>n.id===id))return;
  // Dropped on a collapsed block: it joins that group, placed inside its box.
  const onto=over?null:blockAt(node.position());
  if(onto){
    const taken=Object.entries(branchTree.positions).filter(([k])=>k!==id).map(([,p])=>p),{at,box}=placeInBox(onto.saved,taken);
    positionQueue[id]=branchTree.positions[id]={...at};
    await savePositions();
    if(from)await api(`/branches/groups/${from.id}/members`,'PUT',{remove:[id]});
    if(box!==onto.saved)await api('/branches/groups/'+onto.id,'PUT',{box});
    await api(`/branches/groups/${onto.id}/members`,'PUT',{add:[id]});
    branchSignature='';await branchTask(()=>loadTree(branchOpenId));
    return;
  }
  if(over===from)return;
  // Positions are saved before the tree is loaded again, so the image is drawn where it was dropped.
  await savePositions();
  if(from)await api(`/branches/groups/${from.id}/members`,'PUT',{remove:[id]});
  if(over)await api(`/branches/groups/${over.id}/members`,'PUT',{add:[id]});
  branchSignature='';await branchTask(()=>loadTree(branchOpenId));
}
// Dragging a group's name tag moves the box and its members together; dragging a side resizes the box. A side stops
// at the members, and widening the box around an image adds it when released.
let groupDrag=null;
function startGroupDrag(node){
  const groupId=node.data('group'),g=branchTree.groups.find(x=>x.id===groupId);
  // A collapsed block moves the whole group: its saved box and its members' saved places, by the distance dragged.
  if(node.hasClass('group-block')){
    const saved=blockBoxes.find(x=>x.id===groupId)?.saved;
    if(g&&saved)groupDrag={g,block:true,saved,handle:node.id(),moved:false,start:{...node.position()},
      ports:cy.nodes(`[id ^= "gport:${groupId}:"]`).map(p=>({id:p.id(),at:{...p.position()}}))};
    return;
  }
  const b=groupBoxes.find(x=>x.id===groupId);
  if(!groupId||!b)return;
  groupDrag={g,box:b,handle:node.id(),moved:false,side:node.data('side')||null,start:{...node.position()},rect:{left:b.left,right:b.right,top:b.top,bottom:b.bottom},
    members:g.members.map(id=>({id,at:{...cy.getElementById(id).position()}}))};
}
function placeGroupChrome(g,rect,skip){
  for(const part of groupChrome(g,rect)){
    const el=cy.getElementById(part.id);if(el.empty()||part.id===skip)continue;
    el.position(part.position);el.data(part.data);
  }
}
function moveGroupDrag(node){
  const drag=groupDrag,p=node.position();
  drag.moved=true;
  if(drag.block){
    // The ports, and the lines to them, move with the block.
    const d={x:p.x-drag.start.x,y:p.y-drag.start.y};
    for(const port of drag.ports)cy.getElementById(port.id).position({x:port.at.x+d.x,y:port.at.y+d.y});
    return;
  }
  if(!drag.side){
    const d={x:p.x-drag.start.x,y:p.y-drag.start.y};
    for(const m of drag.members)cy.getElementById(m.id).position({x:m.at.x+d.x,y:m.at.y+d.y});
    drag.rect=moveBox(drag.box,d);
  }else{
    // A side moves on one axis only, and not past the members (with room for their captions).
    const inner=fittedBox(drag.members.map(m=>m.id),Object.fromEntries(drag.members.map(m=>[m.id,m.at])));
    const r={left:drag.box.left,right:drag.box.right,top:drag.box.top,bottom:drag.box.bottom};
    if(drag.side==='left')r.left=Math.min(p.x,inner.left);
    if(drag.side==='right')r.right=Math.max(p.x,inner.right);
    if(drag.side==='top')r.top=Math.min(p.y,inner.top);
    if(drag.side==='bottom')r.bottom=Math.max(p.y,inner.bottom);
    drag.rect=r;
    node.position(drag.side==='left'||drag.side==='right'?{x:r[drag.side],y:(r.top+r.bottom)/2}:{x:(r.left+r.right)/2,y:r[drag.side]});
  }
  placeGroupChrome(drag.g,drag.rect,node.id());
}
async function endGroupDrag(){
  const drag=groupDrag;groupDrag=null;
  if(!drag)return;
  if(drag.block){
    const at=cy.getElementById(drag.handle).position(),d={x:at.x-drag.start.x,y:at.y-drag.start.y};
    for(const id of drag.g.members){const p=branchTree.positions[id];if(p)positionQueue[id]=branchTree.positions[id]={x:p.x+d.x,y:p.y+d.y};}
    await savePositions();
    await api('/branches/groups/'+drag.g.id,'PUT',{box:moveBox(drag.saved,d)});
    branchSignature='';await branchTask(()=>loadTree(branchOpenId));
    return;
  }
  const saved=drag.rect;
  if(!drag.side){
    for(const m of drag.members)positionQueue[m.id]=branchTree.positions[m.id]={...cy.getElementById(m.id).position()};
    await savePositions();
  }
  await api('/branches/groups/'+drag.g.id,'PUT',{box:saved});
  if(drag.side){
    // Images the wider box now surrounds join the group.
    const inside=branchTree.nodes.filter(n=>!drag.g.members.includes(n.id)&&n.label_key&&n.kind!=='pending').map(n=>[n.id,cy.getElementById(n.id)])
      .filter(([,el])=>el.nonempty()&&(p=>p.x>=drag.rect.left&&p.x<=drag.rect.right&&p.y>=drag.rect.top&&p.y<=drag.rect.bottom)(el.position())).map(([id])=>id);
    if(inside.length)await api(`/branches/groups/${drag.g.id}/members`,'PUT',{add:inside});
  }
  branchSignature='';await branchTask(()=>loadTree(branchOpenId));
}
// Sends the positions of images dragged since the last save.
async function savePositions(){
  clearTimeout(positionTimer);
  const positions=positionQueue;positionQueue={};
  if(Object.keys(positions).length)await api('/branches/layout','PUT',{positions});
}
async function toggleGroup(groupId){
  const g=branchTree.groups.find(x=>x.id===groupId);if(!g)return;
  await api('/branches/groups/'+g.id,'PUT',{collapsed:!g.collapsed});
  branchSignature='';await branchTask(()=>loadTree(branchOpenId));
  const next=branchTree.groups.find(x=>x.id===groupId);if(next)showGroup(next);
}
// Every connection drawn for a pair: its own line, or the pieces standing in for it through a group's ports.
function pairEdges(pairId){return cy.getElementById(pairId).union(cy.edges(`[pair = "${pairId}"]`));}
// Group the selected images (Group in the toolbar, or Ctrl+G).
async function groupSelected(){
  if(!cy||!branchTree)return;
  const ids=cy.$('node:selected').map(n=>n.id()).filter(id=>branchTree.nodes.some(n=>n.id===id));
  if(!ids.length){notice('Select the images to group first: shift-click them, or shift-drag a box around them.');return;}
  const name=prompt(`Name this group of ${count(ids.length,'image','images')}`,'Group');if(name===null)return;
  const g=await api('/branches/groups','POST',{name,members:ids,box:fittedBox(ids,branchTree.positions)});
  quietUnselect();branchSignature='';await branchTask(()=>loadTree(branchOpenId));
  const made=branchTree.groups.find(x=>x.id===g.id);if(made)showGroup(made);
}
$('#group-selected').onclick=run(groupSelected);
document.addEventListener('keydown',e=>{
  if((e.key==='g'||e.key==='G')&&(e.ctrlKey||e.metaKey)&&!e.altKey&&!$('#branches').hidden&&!$('#tree-view').hidden&&!builder
     &&!document.querySelector('dialog[open]')&&!e.target.closest?.('input,textarea,select')){e.preventDefault();run(groupSelected)();}
});
// A group's panel: its name, its ports' names, Expand or Collapse, and Ungroup.
function showGroup(g){
  if(!g)return;
  stopBranchVideo();
  $('#branch-preview').replaceChildren(el('p','muted',g.collapsed
    ?'Collapsed: the images inside are not drawn, and a stand-in connection runs to each port. Chains through it still play and export. Double-click the block, or press Expand, to work inside it.'
    :'Drag an image into the box to add it, or a member out of the box to take it out. Double-click the group\'s name, or press Collapse, to fold it into one block.'));
  const name=el('input');name.maxLength=80;name.value=g.name;name.setAttribute('aria-label','Group name');
  name.onchange=run(async()=>{await api('/branches/groups/'+g.id,'PUT',{name:name.value});branchSignature='';await branchTask(()=>loadTree(branchOpenId));});
  const field=el('label','branch-label','Name');field.append(name);
  const ports=(list,title)=>{
    if(!list.length)return [];
    const box=el('div','group-ports');box.append(el('span','eyebrow',title));
    for(const port of list){
      const input=el('input');input.maxLength=40;input.placeholder=nodeName(port.node);input.value=port.name;
      input.setAttribute('aria-label',`${title} port name for ${nodeName(port.node)}`);
      input.title='The port\'s name on the collapsed block; empty uses the outside image\'s name';
      input.onchange=run(async()=>{
        // From the group as it is now: an earlier rename in this panel has reloaded the tree since it opened.
        const now=branchTree.groups.find(x=>x.id===g.id)||g;
        const names=Object.fromEntries([...now.inputs,...now.outputs].filter(p=>p.key&&p.name).map(p=>[p.key,p.name]));
        if(input.value.trim())names[port.key]=input.value.trim();else delete names[port.key];
        await api('/branches/groups/'+g.id,'PUT',{ports:names});branchSignature='';await branchTask(()=>loadTree(branchOpenId));
      });
      box.append(input);
    }
    return [box];
  };
  $('#branch-info').replaceChildren(el('span','eyebrow',`GROUP · ${count(g.members.length,'IMAGE','IMAGES')} · ${count(g.inputs.length,'INPUT','INPUTS')} · ${count(g.outputs.length,'OUTPUT','OUTPUTS')}`),
    field,...ports(g.inputs,'Inputs'),...ports(g.outputs,'Outputs'));
  const grid=el('div','branch-grid');
  grid.append(actionButton(g.collapsed?'Expand':'Collapse',()=>toggleGroup(g.id),g.collapsed?'Draw the images inside again, in a box (double-click does the same)':'Fold the group into one block with a port for each outside image (double-click does the same)'),
    actionButton('Ungroup',async()=>{
      if(!confirm(`Ungroup "${g.name}"? The images and clips stay exactly as they are.`))return;
      await api('/branches/groups/'+g.id,'DELETE');branchSignature='';await branchTask(()=>loadTree(branchOpenId));clearBranchPanel();
    },'Remove the group. Nothing inside it changes'));
  $('#branch-actions').replaceChildren(grid);
}
