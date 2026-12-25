import copy
import json
import re
import secrets
from pathlib import Path
from .comfy import choices
from .config import ROOT


def packages():
    result = {p.stem:json.loads(p.read_text('utf-8')) for p in sorted((ROOT/'workflows').glob('*.json'))}
    # Schnell uses the same topology with its own tested sampling profile.
    schnell = copy.deepcopy(result['flux-dev'])
    schnell.update(id='flux-schnell', name='FLUX Schnell · Draft',
                   description='Four-step drafts for quick iteration. Separate model from Dev.',
                   model_contains=['flux1-schnell'])
    schnell['profiles'] = {key:{'steps':4,'cfg':0} for key in ('fast','balanced','quality','maximum')}
    result['flux-schnell'] = schnell
    return result


def validate_graph(graph, info):
    errors = []
    for node_id, node in graph.items():
        definition = info.get(node['class_type'])
        if not definition:
            errors.append('Missing node: '+node['class_type']); continue
        required = definition.get('input',{}).get('required',{})
        for name, spec in required.items():
            # A list of inputs that grows as they are connected (reference images, say) may stay empty.
            if str(spec[0]).startswith('COMFY_AUTOGROW') and spec[1].get('template',{}).get('min',0)==0:
                continue
            if name not in node['inputs']:
                errors.append(f'{node["class_type"]}: missing input {name}'); continue
            value = node['inputs'][name]
            if isinstance(value,list):
                if len(value)!=2 or value[0] not in graph:
                    errors.append(f'Invalid connection: {node_id}.{name}')
            else:
                options = choices(info,node['class_type'],name)
                # Input images and videos are staged after compilation, before remote submission.
                staged = node['class_type'] in ('LoadImage','LoadVideo') and isinstance(value,str) and value.startswith('pixanvil/')
                if options and value not in options and not staged:
                    errors.append(f'{node["class_type"]}: unavailable {name} = {value}')
    return sorted(set(errors))


def installed_adapters(package, info, embeddings):
    """What a workflow can add to its checkpoint, from what is installed: LoRAs and embeddings in the workflow's
    folder (`sd15/`, `sdxl/`), and every hypernetwork where the model family has them. Empty for a workflow
    that takes none."""
    adapters = package.get('adapters')
    if not adapters:
        return {}
    def inside(names, folder): return [n for n in names if folder and n.startswith(folder)]
    return {'loras': inside(choices(info,'LoraLoader','lora_name'), adapters.get('loras')),
            'hypernetworks': choices(info,'HypernetworkLoader','hypernetwork_name') if adapters.get('hypernetworks') else [],
            'embeddings': inside(embeddings, adapters.get('embeddings'))}


def use_embeddings(text, names):
    """(text for ComfyUI, embeddings used). A whole word that is the name of an installed embedding, in any letter
    case, becomes `embedding:<folder/name>`, the form ComfyUI reads. A1111 takes the bare word, so prompts carry
    over unchanged. `names` are as ComfyUI lists them, folder included."""
    by_word = {name.rsplit('/',1)[-1].lower(): name for name in names}
    if not by_word:
        return text, []
    used = []
    def swap(match):
        name = by_word[match[0].lower()]
        if name not in used: used.append(name)
        return 'embedding:'+name
    words = '|'.join(re.escape(word) for word in sorted(by_word, key=len, reverse=True))
    # Not inside a longer word, a path or a file name, nor a name already written as embedding:<name>.
    return re.sub(rf'(?<![\w:/.-])(?:{words})(?![\w/-]|\.\w)', swap, text, flags=re.IGNORECASE), used


def catalog(info, embeddings=()):
    results = []
    for package in packages().values():
        node, field = package['model_source']
        # Hidden entries are download-cache files (.cache/huggingface/...), not models.
        models = [m for m in choices(info,node,field)
                  if not m.startswith('.') and any(s.lower() in m.lower() for s in package['model_contains'])]
        graph = copy.deepcopy(package['graph'])
        for n, key in package['bindings']['model']:
            graph[n]['inputs'][key] = models[0] if models else ''
        errors = validate_graph(graph,info)
        if not models:
            errors.insert(0,'No compatible installed model')
        entry = {k:v for k,v in package.items() if k not in ('graph','bindings','model_contains','model_source')}
        if 'control_video' in package:
            # The page needs only the kinds of guidance on offer, not their nodes.
            entry['control_video'] = {'types':{key:kind['label'] for key,kind in package['control_video']['types'].items()}}
        results.append(entry | installed_adapters(package,info,embeddings) | {'models':models,'available':not errors,'issues':errors})
    return results


def fit_canvas(size, pixels, step=64, largest=1536):
    """A canvas with the source's aspect ratio at about `pixels`, in multiples of `step` (64 by default, as the API accepts)."""
    ratio = size[0]/size[1]
    def side(value): return min(largest,max(256,round(value/step)*step))
    return side((pixels*ratio)**.5), side((pixels/ratio)**.5)


def control_clip(data, seconds):
    """(width, height, frames, fps) of a clip that follows a source video `seconds` long.

    A canvas or length given in the request wins. Otherwise the canvas takes the source's shape, and the
    clip is as long as the source, shortened to a length the model accepts."""
    package = packages().get(data['workflow']) or {}
    control = package.get('control_video')
    if not control:
        raise ValueError('Choose a video workflow that can follow a video')
    if data.get('width') and data.get('height'):
        width, height = data['width'], data['height']
    else:
        width, height = fit_canvas(data['source_size'], control['pixels'])
    rule, fps = package['frames'], package['defaults']['fps']
    frames = data.get('frames')
    if not frames:
        steps = int((min(seconds*fps, rule['max'])-rule['offset'])//rule['step'])
        frames = max(rule['min'], rule['offset']+steps*rule['step'])
    return width, height, frames, fps


def compile_recipe(values, info, advanced=True, embeddings=()):
    """(recipe, ComfyUI graph) for a request. `embeddings` are the embedding names ComfyUI has installed."""
    data = copy.deepcopy(values)
    package = packages().get(data['workflow'])
    if not package:
        raise ValueError('Unknown workflow')
    entry = next(c for c in catalog(info,embeddings) if c['id']==data['workflow'])
    if not entry['available']:
        raise ValueError('; '.join(entry['issues']))
    data['model'] = data.get('model') or entry['models'][0]
    if data['model'] not in entry['models']:
        raise ValueError('Model is not compatible with this workflow')
    if data.get('negative') and not package['negative']:
        raise ValueError('This workflow does not support negative prompts')
    emphasis = data.get('emphasis',[])
    if emphasis and not package['emphasis']:
        raise ValueError('Phrase emphasis is not supported by this workflow; choose SDXL or remove weights')
    video = package.get('media')=='video'
    defaults = package.get('defaults',{})
    operation = data.get('operation','txt2img')
    start = package.get('start_image')
    reference, control = package.get('reference_images'), package.get('control_video')
    references = data.get('reference_inputs') or []
    if package.get('image_required') and operation=='txt2img':
        raise ValueError('This workflow animates an image; add a start image' if start
                         else 'This workflow needs a reference image or a video to follow')
    if operation=='ref2vid' and not (reference and video):
        raise ValueError('Choose a video workflow that takes reference images')
    if operation=='ref2img' and not (reference and not video):
        raise ValueError('Choose an image workflow that takes reference images')
    if operation=='vid2vid' and not control:
        raise ValueError('Choose a video workflow that can follow a video')
    if references and not reference:
        raise ValueError('This workflow does not take reference images')
    if reference and len(references)>reference['max']:
        raise ValueError(f'This workflow takes up to {reference["max"]} reference images')
    if operation in ('ref2vid','ref2img') and not references:
        raise ValueError('Add a reference image')
    if operation=='img2vid':
        if not start:
            raise ValueError('Choose a video workflow that accepts a start image')
        if not data.get('width') or not data.get('height'):
            data['width'],data['height'] = fit_canvas(data['source_size'],start['pixels'])
    source = package.get('source_image')
    if source and operation!='edit':
        raise ValueError('This workflow changes an existing image; open one in the Gallery and choose Edit')
    if operation=='edit':
        if not source:
            raise ValueError('Choose an image-editing workflow for Edit')
        # The edit keeps the source's shape; the saved asset records the exact output size.
        data['width'],data['height'] = data['source_size']
    if operation=='ref2img':
        # The image keeps the shape of <Picture 1>, at the size the model scales its references to.
        data['width'],data['height'] = fit_canvas(data['source_size'], reference['pixels'], reference['step'], package['max_side'])
        data['source_fit'] = 'scale'
    for field in ('width','height'):
        data[field] = data.get(field) or defaults.get(field,1024)
    # An edit's size only records its source's shape; the edit model picks its own canvas.
    largest = package.get('max_side',1536)
    if operation!='edit' and max(data['width'],data['height'])>largest:
        raise ValueError(f'This workflow makes images up to {largest} pixels on a side')
    for field in ('frames','fps'):
        data[field] = (data.get(field) or defaults[field]) if video else None
    if video:
        # Each video model accepts its own frame counts (LTX: 8n+1, MiniMax H3: 17n+5, Wan: 4n+1).
        rule = package['frames']
        if not rule['min']<=data['frames']<=rule['max'] or (data['frames']-rule['offset'])%rule['step']:
            raise ValueError(f'Frame count must be a multiple of {rule["step"]} plus {rule["offset"]}, '
                             f'from {rule["min"]} to {rule["max"]}')
    # The LTX2 encoder node fails on an empty negative prompt, so its package supplies one.
    data['negative'] = data.get('negative') or defaults.get('negative','')
    if video and (operation not in ('txt2img','img2vid','ref2vid','vid2vid') or data.get('refinement')):
        raise ValueError('Video workflows create clips from a prompt, images or a video; other image tools and second-model refinement are unavailable')
    data['media'] = package.get('media','image')
    resolved_prompt = data['prompt']
    for item in emphasis:
        phrase = item['text']
        if phrase not in resolved_prompt:
            raise ValueError('Emphasis phrase must occur in the prompt: '+phrase)
        escaped = phrase.replace('(',r'\(').replace(')',r'\)')
        resolved_prompt = resolved_prompt.replace(phrase,f'({escaped}:{item["weight"]:g})',1)
    profile = package['profiles'][data['quality']]
    data['steps'] = data.get('steps') or profile['steps']
    data['cfg'] = profile['cfg'] if data.get('cfg') is None else data['cfg']
    if package['id']=='flux-schnell' and (data['steps']!=4 or data['cfg']!=0):
        raise ValueError('Schnell template requires four steps and guidance 0')
    # A model distilled to a fixed schedule runs only its profile's steps and guidance.
    if package.get('fixed_sampling') and (data['steps'],data['cfg'])!=(profile['steps'],profile['cfg']):
        raise ValueError(f'This workflow always runs {profile["steps"]} steps at guidance {profile["cfg"]:g}; leave steps and guidance empty')
    seed_max = package.get('seed_max')
    if data['seed'] in ('','-1','random'):
        # A limited range keeps headroom so consecutive batch seeds stay valid.
        data['seed'] = str(secrets.randbelow(seed_max-7) if seed_max else secrets.randbits(63))
    else:
        data['seed'] = str(int(data['seed']))
    if seed_max and int(data['seed'])>seed_max:
        raise ValueError(f'This workflow accepts seeds up to {seed_max}')
    # The prompt is saved as typed; a recipe names the embeddings its words stood for only when there are some.
    resolved_prompt, used = use_embeddings(resolved_prompt, entry.get('embeddings',[]))
    resolved_negative, used_negative = use_embeddings(data['negative'], entry.get('embeddings',[]))
    if used or used_negative:
        data['embeddings'] = used+[name for name in used_negative if name not in used]
        data['resolved_negative'] = resolved_negative
    adapters = package.get('adapters')
    loras, hypernetworks = data.get('loras') or [], data.get('hypernetworks') or []
    if (loras or hypernetworks) and not adapters:
        raise ValueError('This workflow does not take LoRAs or hypernetworks')
    # One that is switched off stays in the recipe and out of the render, so it need not be installed.
    active = [lora for lora in loras if lora.get('enabled',True)]
    active_networks = [network for network in hypernetworks if network.get('enabled',True)]
    for lora in active:
        if lora['name'] not in entry['loras']:
            raise ValueError('LoRA is not installed for this workflow: '+lora['name'])
    for network in active_networks:
        if network['name'] not in entry['hypernetworks']:
            raise ValueError('Hypernetwork is not installed for this workflow: '+network['name'])
    data['schema_version'] = 1
    data['workflow_version'] = package['version']
    data['resolved_prompt'] = resolved_prompt
    data['sampler'] = package.get('sampler') or ('euler' if package['family']=='flux' else 'dpmpp_2m')
    data['scheduler'] = package.get('scheduler') or ('simple' if package['family']=='flux' else 'karras')
    graph = copy.deepcopy(package['graph'])
    for field, bindings in package['bindings'].items():
        value = resolved_prompt if field=='prompt' else resolved_negative if field=='negative' else data.get(field,'')
        if field=='seed': value=int(value)
        for node, key in bindings:
            graph[node]['inputs'][key]=value
    if active or active_networks:
        # Each LoRA changes the checkpoint and its text encoder and hands both to the next, in stack order; each
        # hypernetwork then changes the model alone. Whatever read the checkpoint now reads the end of that chain.
        # A family whose LoRAs patch the diffusion model only (Qwen-Image, FLUX 3 Klein) names no text-encoder output.
        model, clip = list(adapters['model']), adapters.get('clip') and list(adapters['clip'])
        for index, lora in enumerate(active):
            if clip:
                graph[f'lora-{index}'] = {'class_type':'LoraLoader','inputs':{'model':model,'clip':clip,'lora_name':lora['name'],
                                          'strength_model':lora['weight'],'strength_clip':lora['weight']}}
                model, clip = [f'lora-{index}',0], [f'lora-{index}',1]
            else:
                graph[f'lora-{index}'] = {'class_type':'LoraLoaderModelOnly','inputs':{'model':model,'lora_name':lora['name'],
                                          'strength_model':lora['weight']}}
                model = [f'lora-{index}',0]
        for index, network in enumerate(active_networks):
            graph[f'hypernetwork-{index}'] = {'class_type':'HypernetworkLoader','inputs':{'model':model,
                                              'hypernetwork_name':network['name'],'strength':network['weight']}}
            model = [f'hypernetwork-{index}',0]
        for node, key in adapters['model_inputs']: graph[node]['inputs'][key] = model
        for node, key in adapters.get('clip_inputs',[]): graph[node]['inputs'][key] = clip
    if operation=='edit':
        graph[source['node']]['inputs'][source['input']] = 'pixanvil/'+data['input_name']
    if operation=='img2vid':
        # The clip opens on the start image and closes on the end image, each center-cropped to the canvas.
        for key,field in (('start','input_name'),('end','end_input_name')):
            if not data.get(field): continue
            target = package.get(key+'_image')
            if not target:
                raise ValueError(f'This workflow does not accept {"a start" if key=="start" else "an end"} image')
            graph[key+'-image'] = {'class_type':'LoadImage','inputs':{'image':'pixanvil/'+data[field]}}
            graph[key+'-size'] = {'class_type':'ImageScale','inputs':{'image':[key+'-image',0],'upscale_method':'lanczos',
                                  'width':data['width'],'height':data['height'],'crop':'center'}}
            graph[target['node']]['inputs'][target['input']] = [key+'-size',0]
        data['source_fit'] = 'center-crop'
    # The prompt calls reference images <Picture 1>, <Picture 2>, ... in this order. A package whose model wants its
    # references at a set size resizes each one first; `first` is the number its node gives the first reference.
    for index, item in enumerate(references):
        image = f'reference-image-{index}'
        graph[image] = {'class_type':'LoadImage','inputs':{'image':'pixanvil/'+item['name']}}
        if reference.get('resize'):
            resize = copy.deepcopy(reference['resize'])
            resize['inputs']['image'] = [image,0]
            graph[f'reference-size-{index}'] = resize
            image = f'reference-size-{index}'
        graph[reference['node']]['inputs'][f'{reference["input"]}{index+reference.get("first",0)}'] = [image,0]
    if operation=='vid2vid':
        # The source video, already cut to this clip's canvas, length and frame rate, becomes the guidance the model follows.
        kind = control['types'].get(data.get('control'))
        if not kind:
            raise ValueError('Unknown kind of video guidance: '+str(data.get('control')))
        graph.update(copy.deepcopy(control['graph']))
        graph.update(copy.deepcopy(kind['graph']))
        node, key = control['file']
        graph[node]['inputs'][key] = 'pixanvil/'+data['input_name']
        for node, key in control['model_inputs']:
            graph[node]['inputs'][key] = list(control['model'])
        data['source_fit'] = 'center-crop'
    errors=validate_graph(graph,info)
    if errors: raise ValueError('; '.join(errors))
    if advanced and not video:
        from .image_tools import extend_graph
        data, graph = extend_graph(data,graph,info)
    return data, graph
