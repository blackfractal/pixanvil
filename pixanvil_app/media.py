import hashlib
import io
import json
import re
from pathlib import Path
from PIL import Image, PngImagePlugin

from . import sequence

Image.MAX_IMAGE_PIXELS = 40_000_000


def safe_path(root, relative):
    root = Path(root).resolve()
    target = (root / relative).resolve()
    if not target.is_relative_to(root):
        raise ValueError('Path escapes library')
    return target


def staged_inputs(recipe):
    """(file name, SHA-256) of every saved source file a job reads: its source image or video, its end image
    and its reference images."""
    pairs = [(recipe.get('input_name'), recipe.get('source_sha256')), (recipe.get('end_input_name'), recipe.get('end_sha256'))]
    pairs += [(item['name'], item['sha256']) for item in recipe.get('reference_inputs') or []]
    return [(name, digest) for name, digest in pairs if name]


def locations(job, index, suffix):
    root = Path(job['recipe']['library']).resolve()
    folder = root / 'Generations' / job['created'][:10]
    folder.mkdir(parents=True, exist_ok=True)
    asset_id = f'{job["id"]}-{index}'
    thumb = root / '.thumbnails' / (asset_id+'.jpg')
    thumb.parent.mkdir(parents=True,exist_ok=True)
    return root, asset_id, folder / (asset_id+suffix), thumb


def save_thumbnail(source, thumb):
    preview=source.convert('RGB'); preview.thumbnail((600,600))
    temp_thumb=thumb.with_suffix('.jpg.part')
    preview.save(temp_thumb,format='JPEG',quality=88); temp_thumb.replace(thumb)


def register(store, job, asset_id, root, path, thumb, width, height):
    recipe = job['recipe']
    sidecar=path.with_suffix('.json')
    temp_json=sidecar.with_suffix('.json.part')
    temp_json.write_text(json.dumps({'asset_id':asset_id,'recipe':recipe,'api_graph':job['graph'],
                                    'sha256':hashlib.sha256(path.read_bytes()).hexdigest()},indent=2),encoding='utf-8')
    temp_json.replace(sidecar)
    store.add_asset({'id':asset_id,'job_id':job['id'],'root':str(root),'path':str(path.relative_to(root)),
                     'thumbnail':str(thumb.relative_to(root)),'recipe':recipe,'width':width,'height':height})
    return asset_id


def last_frame_files(path, thumb):
    """Where a clip keeps its full-size last frame and that frame's thumbnail."""
    return path.with_suffix('.last.png'), thumb.with_suffix('.last.jpg')


def collect_video(store, job, data, poster, index, last=None):
    """Save an MP4 with a poster thumbnail. The recipe lives in the JSON sidecar, not in the file."""
    if data[4:8]!=b'ftyp':
        raise ValueError('Video output is not an MP4 file')
    root, asset_id, path, thumb = locations(job, index, '.mp4')
    temp=path.with_suffix('.mp4.part')
    temp.write_bytes(data); temp.replace(path)
    # The full-size first frame stays beside the clip so it can be edited and animated again.
    frame=path.with_suffix('.png.part')
    frame.write_bytes(poster); frame.replace(path.with_suffix('.png'))
    # The last frame is where Branches continues the shot from.
    if last:
        last_path, last_thumb = last_frame_files(path, thumb)
        with Image.open(io.BytesIO(last)) as source:
            source.load()
            save_thumbnail(source, last_thumb)
        part=last_path.with_suffix('.part')
        part.write_bytes(last); part.replace(last_path)
    with Image.open(io.BytesIO(poster)) as source:
        source.load()
        save_thumbnail(source, thumb)
        width,height=source.size
    return register(store, job, asset_id, root, path, thumb, width, height)


def collect(store, job, data, index):
    root, asset_id, path, thumb = locations(job, index, '.png')
    recipe = job['recipe']
    with Image.open(io.BytesIO(data)) as source:
        source.load()
        metadata = PngImagePlugin.PngInfo()
        for key,value in source.info.items():
            if isinstance(value,str) and len(value)<4_000_000:
                metadata.add_text(key,value)
        metadata.add_text('pixanvil',json.dumps({'asset_id':asset_id,'recipe':recipe}))
        metadata.add_text('prompt',json.dumps(job['graph']))
        metadata.add_text('parameters',f'{recipe["resolved_prompt"]}\nNegative prompt: {recipe.get("negative","")}\nSteps: {recipe["steps"]}, Sampler: {recipe["sampler"]}, CFG scale: {recipe["cfg"]}, Seed: {recipe["seed"]}, Size: {recipe["width"]}x{recipe["height"]}, Model: {recipe["model"]}')
        temp=path.with_suffix('.png.part')
        source.save(temp,format='PNG',pnginfo=metadata)
        temp.replace(path)
        save_thumbnail(source, thumb)
        width,height=source.size
    return register(store, job, asset_id, root, path, thumb, width, height)


def import_image(store, library, data, name, asset_id=None, **extra):
    """Add an image file to the library. The same file imported twice is one asset.

    `asset_id` replaces that content-based identity when provenance matters more than the pixels: a frame
    saved from a clip is its own image even if another clip produced identical bytes.
    `extra` adds recipe fields, such as the clip a frame was taken from."""
    digest=hashlib.sha256(data).hexdigest()
    asset_id=asset_id or 'import-'+digest[:20]
    existing=store.asset(asset_id)
    if existing: return existing
    root=Path(library).resolve()
    folder=root/'Imports'; folder.mkdir(parents=True,exist_ok=True)
    thumb=root/'.thumbnails'/(asset_id+'.jpg'); thumb.parent.mkdir(parents=True,exist_ok=True)
    path=folder/(asset_id+'.png')
    with Image.open(io.BytesIO(data)) as source:
        source.load()
        temp=path.with_suffix('.png.part')
        # A PNG is kept byte for byte so any generation settings inside it survive.
        if source.format=='PNG': temp.write_bytes(data)
        else: source.convert('RGB').save(temp,format='PNG')
        temp.replace(path)
        save_thumbnail(source, thumb)
        width,height=source.size
    title=Path(name or 'image').stem[:200] or 'image'
    recipe={'operation':'import','workflow':'import','media':'image','prompt':title,'resolved_prompt':title,
            'negative':'','model':'','seed':'0','steps':0,'cfg':0,'sampler':'none','scheduler':'none',
            'width':width,'height':height,'original_name':Path(name or '').name[:200],'source_sha256':digest} | extra
    store.add_asset({'id':asset_id,'job_id':None,'root':str(root),'path':str(path.relative_to(root)),
                     'thumbnail':str(thumb.relative_to(root)),'recipe':recipe,'width':width,'height':height})
    return store.asset(asset_id)


def is_mp4(head):
    """Whether a file starting with these bytes is an MP4 (an ISO media file that is not a QuickTime movie)."""
    return head[4:8] == b'ftyp' and head[8:12] != b'qt  '


def import_video(store, library, upload, name, digest):
    """Add an MP4 already written to `upload` (inside the library) to the library as a clip of its own. The same file
    imported twice is one asset; `upload` is moved into place or removed.

    Its first and last frames are kept beside it with thumbnails, the same files a generated clip keeps, so Branches
    can draw it between two frame nodes and build from either end."""
    upload = Path(upload)
    asset_id = 'import-'+digest[:20]
    if existing := store.asset(asset_id):
        upload.unlink(missing_ok=True)
        return existing
    root = Path(library).resolve()
    folder = root/'Imports'; folder.mkdir(parents=True, exist_ok=True)
    thumb = root/'.thumbnails'/(asset_id+'.jpg'); thumb.parent.mkdir(parents=True, exist_ok=True)
    path = folder/(asset_id+'.mp4')
    last_path, last_thumb = last_frame_files(path, thumb)
    made = [path, path.with_suffix('.png'), thumb, last_path, last_thumb]
    try:
        info = sequence.probe(upload)
        upload.replace(path)
        sequence.first_frame(path, path.with_suffix('.png'))
        sequence.last_frame(path, last_path)
        with Image.open(path.with_suffix('.png')) as first:
            first.load(); save_thumbnail(first, thumb)
        with Image.open(last_path) as last:
            last.load(); save_thumbnail(last, last_thumb)
    except BaseException:
        upload.unlink(missing_ok=True)
        for file in made: file.unlink(missing_ok=True)
        raise
    title = Path(name or 'video').stem[:200] or 'video'
    recipe = {'operation': 'import', 'workflow': 'import', 'media': 'video', 'prompt': title, 'resolved_prompt': title,
              'negative': '', 'model': '', 'seed': '', 'steps': '', 'cfg': '',
              'width': info.width, 'height': info.height, 'fps': info.fps, 'frames': round(info.seconds*info.fps),
              'original_name': Path(name or '').name[:200], 'source_sha256': digest}
    store.add_asset({'id': asset_id, 'job_id': None, 'root': str(root), 'path': str(path.relative_to(root)),
                     'thumbnail': str(thumb.relative_to(root)), 'recipe': recipe, 'width': info.width, 'height': info.height})
    return store.asset(asset_id)


ADAPTER_TAG = re.compile(r'<(lora|lyco|hypernet):([^:>]+)(?::([^:>]*))?[^>]*>')


def take_adapter_tags(prompt):
    """(prompt without tags, LoRAs, hypernetwork) from an A1111 prompt.

    A1111 names LoRAs and a hypernetwork in the prompt as `<lora:name:weight>` and `<hypernet:name:weight>`, then
    removes the tags before the model reads it. Names are file names without folder or extension; matching them to
    installed files is left to the page. A1111 applies one hypernetwork, so only the first is kept."""
    loras, hypernetwork = [], None
    for kind, name, weight in ADAPTER_TAG.findall(prompt):
        try: weight = float(weight)
        except ValueError: weight = 1.0
        if kind == 'hypernet':
            hypernetwork = hypernetwork or {'name': name.strip(), 'weight': weight}
        else:
            loras.append({'name': name.strip(), 'weight': weight, 'enabled': True})
    text = re.sub(r'(?:\s*,)+\s*,', ',', ADAPTER_TAG.sub('', prompt))
    return re.sub(r'[ \t]{2,}', ' ', text).strip(' ,\n'), loras, hypernetwork


def inspect_image(data):
    with Image.open(io.BytesIO(data)) as im:
        im.load()
        raw={k:v for k,v in im.info.items() if isinstance(v,str)}
        if 'pixanvil' in raw:
            parsed=json.loads(raw['pixanvil'])
            return {'format':'pixanvil','recipe':parsed['recipe'],'raw':raw}
        if 'parameters' in raw:
            text=raw['parameters']; fields={}
            lines=text.strip().splitlines()
            tail=lines[-1] if lines and re.search(r'Steps: \d+',lines[-1]) else ''
            body='\n'.join(lines[:-1]) if tail else text
            prompt,sep,negative=body.partition('\nNegative prompt: ')
            prompt,loras,hypernetwork=take_adapter_tags(prompt)
            for match in re.finditer(r'(?:^|,\s*)([\w /-]+):\s*("(?:[^"\\]|\\.)*"|[^,]*)',tail):
                val=match.group(2)
                fields[match.group(1)]=json.loads(val) if val.startswith('"') else val.strip()
            recipe={'prompt':prompt,'negative':negative if sep else '', 'seed':fields.get('Seed','-1'),
                    'model':fields.get('Model',''),'loras':loras,'hypernetwork':hypernetwork}
            for src,dest in [('Steps','steps'),('CFG scale','cfg')]:
                if src in fields:
                    try: recipe[dest]=float(fields[src]) if dest=='cfg' else int(fields[src])
                    except ValueError: pass
            size=fields.get('Size','').split('x')
            if len(size)==2 and all(x.isdigit() for x in size):
                recipe.update(width=int(size[0]),height=int(size[1]))
            return {'format':'a1111','recipe':recipe,'fields':fields,'raw':raw,
                    'notice':'Settings recovered; model, sampler, and workflow compatibility must be checked.'}
        if 'prompt' in raw or 'workflow' in raw:
            return {'format':'comfyui','recipe':None,'raw':raw,
                    'notice':'Graph preserved. Arbitrary graphs are not automatically mapped to generation controls.'}
        return {'format':'none','recipe':None,'raw':raw,'notice':'No generation metadata found. Original seed and prompt cannot be recovered.'}
