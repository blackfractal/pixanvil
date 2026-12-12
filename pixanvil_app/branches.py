"""Branches: images are nodes, and image-to-video clips are the connections between them.

The graph is derived from what recipes already record -- a clip's start and end image, and the clip a
saved frame came from -- so anything made from Generate, the CLI or an agent appears without extra steps.
A clip end that has not been saved as an image yet is a *virtual* node named after its clip."""


def frame_asset_id(clip_id, which):
    """The id of the image saved from a clip's first or last frame. Fixed by clip and frame, never by pixels,
    so a deleted frame can be recognised and saving it again restores the same identity."""
    return f'frame-{clip_id}-{which}'


def parse_frame_asset_id(asset_id):
    """(clip id, 'first' or 'last') for an id made by frame_asset_id, otherwise None."""
    if not asset_id.startswith('frame-'):
        return None
    clip_id, _, which = asset_id[len('frame-'):].rpartition('-')
    return (clip_id, which) if clip_id and which in ('first', 'last') else None


def split_asset_id(clip_id, frame):
    """The id of the image a split is: the frame's number in its clip, so splitting there again finds it."""
    return f'frame-{clip_id}-at{int(frame)}'


def parse_split_asset_id(asset_id):
    """(take id, frame) for an id made by split_asset_id, otherwise None."""
    if not asset_id.startswith('frame-'):
        return None
    take, _, frame = asset_id[len('frame-'):].rpartition('-at')
    return (take, int(frame)) if take and frame.isdigit() else None


def piece_id(take_id, start_frame, end_frame):
    """A piece's id: its take and frame range. It changes exactly when a cut lands inside the piece."""
    return f'piece:{take_id}:{start_frame}-{end_frame}'


def parse_piece_id(clip_id):
    """(take id, start frame, end frame) for an id made by piece_id, otherwise None."""
    if not clip_id or not clip_id.startswith('piece:'):
        return None
    take, _, frames = clip_id[len('piece:'):].rpartition(':')
    low, _, high = frames.partition('-')
    return (take, int(low), int(high)) if take and low.isdigit() and high.isdigit() else None


def frame_of(asset):
    """'first' or 'last' for an image saved from a clip's frame, the frame's number for a split, otherwise None.

    Frames saved before last frames existed carry no `frame` field; they are all first frames."""
    recipe = asset['recipe']
    if recipe.get('operation') != 'frame' or not recipe.get('parent_asset_id'):
        return None
    return recipe.get('frame', 'first')


def clip_seconds(recipe):
    if recipe.get('frames') and recipe.get('fps'):
        return round(recipe['frames']/recipe['fps'], 1)
    return None


def image_node(asset, added=False):
    return {'id': asset['id'], 'kind': 'image', 'asset_id': asset['id'], 'added': added,
            'prompt': asset['recipe'].get('prompt', ''), 'created': asset['created'],
            'thumbnail': f'/api/assets/{asset["id"]}/thumbnail', 'image': f'/api/assets/{asset["id"]}/file',
            'available': True}


def virtual_node(clip, which, available):
    frame = f'/api/branches/frames/{clip["id"]}/{which}'
    return {'id': f'{clip["id"]}:{which}', 'kind': 'virtual', 'clip_id': clip['id'], 'frame': which,
            'frame_asset_id': frame_asset_id(clip['id'], which),
            'prompt': clip['recipe'].get('prompt', ''), 'created': clip['created'],
            'thumbnail': frame+'?thumbnail=true' if available else None, 'image': frame if available else None,
            'available': available}


def missing_node(asset_id, created):
    """An image a clip started or ended on that has since been deleted. Its clips stay in the tree."""
    return {'id': f'missing:{asset_id}', 'kind': 'missing', 'asset_id': asset_id, 'prompt': '',
            'created': created, 'thumbnail': None, 'image': None, 'available': False}


def pending_node(job, which):
    return {'id': f'job:{job["id"]}:{which}', 'kind': 'pending', 'prompt': job['recipe'].get('prompt', ''),
            'created': job['created'], 'thumbnail': None, 'image': None, 'available': False}


def build(assets, active_jobs, added, has_last_frame):
    """Every node and clip in Branches.

    `has_last_frame(clip)` reports whether a clip's last frame was saved beside it."""
    by_id = {a['id']: a for a in assets}
    frames, splits = {}, {}
    for asset in assets:
        which = frame_of(asset)
        if isinstance(which, int):
            splits.setdefault(asset['recipe']['parent_asset_id'], []).append(asset)
        elif which:
            frames.setdefault((asset['recipe']['parent_asset_id'], which), asset)
    added = set(added)
    nodes, clips = {}, []

    def real(asset):
        nodes.setdefault(asset['id'], image_node(asset, asset['id'] in added))
        return asset['id']

    def virtual(clip, which):
        available = which == 'first' or has_last_frame(clip)
        return nodes.setdefault(f'{clip["id"]}:{which}', virtual_node(clip, which, available))['id']

    def recorded(asset_id, created):
        """The node for an image a recipe names: the image itself, or what stands in for it if it was deleted.

        A deleted frame goes back to being its clip's virtual node, the same node the clip itself now ends
        on, so a chain joined through that frame stays one tree. Any other deleted image is a placeholder."""
        if asset_id in by_id:
            return real(by_id[asset_id])
        frame = parse_frame_asset_id(asset_id)
        if frame and by_id.get(frame[0], {}).get('recipe', {}).get('media') == 'video':
            return virtual(by_id[frame[0]], frame[1])
        node = nodes.setdefault(f'missing:{asset_id}', missing_node(asset_id, created))
        node['created'] = min(node['created'], created)
        return node['id']

    for clip in assets:
        recipe = clip['recipe']
        # A joined chain is a finished product made from clips, not a step in a tree.
        if recipe.get('media') != 'video' or recipe.get('operation') == 'sequence':
            continue
        # Only an image-to-video clip starts or ends on the images its recipe names. A clip that follows a video
        # records that video as its source, and joins Branches the way a text-to-video clip does.
        source_id, end_id = (recipe.get('source_asset_id'), recipe.get('end_asset_id')) if recipe.get('operation') == 'img2vid' else (None, None)
        first, last = frames.get((clip['id'], 'first')), frames.get((clip['id'], 'last'))
        # A text-to-video clip joins Branches once one of its frames has been saved as an image; an imported video
        # joins straight away, between its two frames (unsaved until something is built from them).
        if not (source_id or end_id or first or last or recipe.get('operation') == 'import'):
            continue
        # The image a recipe records wins over a saved frame; a deleted one becomes a placeholder.
        if source_id:
            start_id = recorded(source_id, clip['created'])
        elif first:
            start_id = real(first)
        else:
            start_id = virtual(clip, 'first')
        if end_id:
            target_id = recorded(end_id, clip['created'])
        elif last:
            target_id = real(last)
        else:
            target_id = virtual(clip, 'last')
        made = {'pending': False, 'prompt': recipe.get('prompt', ''), 'workflow': recipe.get('workflow'), 'fps': recipe.get('fps'),
                'seen': clip.get('seen') is not None, 'file': f'/api/assets/{clip["id"]}/file'}
        clips.append(made | {'id': clip['id'], 'source': start_id, 'target': target_id, 'seconds': clip_seconds(recipe),
                             'created': clip['created'], 'thumbnail': f'/api/assets/{clip["id"]}/thumbnail'})
        # The trim path: a take's cut points (splits) cut it into pieces, one between each pair of neighbouring cut points,
        # the take's own start and end included. A piece is the take's file played over a frame range [low, high); the
        # cut frame is the last frame of one piece and the first of the next, as at any join.
        cuts = sorted(splits.get(clip['id'], []), key=lambda s: s['recipe']['frame'])
        if cuts:
            # Every split of a take was probed from the same file, so the latest reading speaks for all of them.
            fps, total = cuts[-1]['recipe']['fps'], cuts[-1]['recipe']['clip_frames']
            points = [(start_id, 0, None)]
            for split in cuts:
                frame = split['recipe']['frame']
                middle = real(split)
                nodes[middle]['split'] = {'clip': clip['id'], 'frame': frame, 'frames': total, 'fps': fps}
                points.append((middle, frame, split))
            points.append((target_id, total-1, None))
            for (source, low, opening), (target, high, _) in zip(points, points[1:]):
                clips.append(made | {
                    'id': piece_id(clip['id'], low, high+1), 'source': source, 'target': target,
                    'created': opening['created'] if opening else cuts[0]['created'],
                    'seconds': round((high+1-low)/fps, 1), 'fps': fps,
                    'thumbnail': f'/api/assets/{opening["id"] if opening else clip["id"]}/thumbnail',
                    'piece': {'clip': clip['id'], 'start_frame': low, 'end_frame': high+1,
                              'start': low/fps, 'end': (high+1)/fps}})

    # Clips still on their way are drawn dashed, ending at a placeholder until they finish.
    for job in active_jobs:
        recipe = job['recipe']
        if recipe.get('operation') != 'img2vid':
            continue
        source_id, end_id = recipe.get('source_asset_id'), recipe.get('end_asset_id')
        start_id = recorded(source_id, job['created']) if source_id else nodes.setdefault(f'job:{job["id"]}:start', pending_node(job, 'start'))['id']
        target_id = recorded(end_id, job['created']) if end_id else nodes.setdefault(f'job:{job["id"]}:end', pending_node(job, 'end'))['id']
        clips.append({'id': f'job:{job["id"]}', 'job_id': job['id'], 'source': start_id, 'target': target_id,
                      'pending': True, 'state': job['state'], 'seconds': clip_seconds(recipe),
                      'prompt': recipe.get('prompt', ''), 'workflow': recipe.get('workflow'), 'created': job['created'],
                      'thumbnail': None, 'file': None})

    # Images added by hand show as trees before they have any clips.
    for asset_id in added:
        if asset_id in by_id:
            real(by_id[asset_id])
    return nodes, clips


def trees(nodes, clips):
    """Split the graph into trees: groups of nodes linked by clips, ignoring direction.

    A tree is identified by its root, its earliest-created real image. When a clip joins two trees,
    the older tree's root stays the root, so its saved name carries over."""
    parent = {node_id: node_id for node_id in nodes}

    def find(node_id):
        while parent[node_id] != node_id:
            parent[node_id] = parent[parent[node_id]]
            node_id = parent[node_id]
        return node_id

    for clip in clips:
        parent[find(clip['source'])] = find(clip['target'])
    members = {}
    for node_id in nodes:
        members.setdefault(find(node_id), []).append(node_id)
    links = {}
    for clip in clips:
        links.setdefault(find(clip['source']), []).append(clip)
    result = []
    for key, node_ids in members.items():
        # The root is the earliest real image; a tree whose images were all deleted falls back to a placeholder, and an
        # imported video with neither frame saved yet to its first frame.
        candidates = ([nodes[n] for n in node_ids if nodes[n]['kind'] == 'image']
                      or [nodes[n] for n in node_ids if nodes[n]['kind'] == 'missing']
                      or [nodes[n] for n in node_ids if nodes[n]['kind'] == 'virtual'])
        if not candidates:
            continue
        root = min(candidates, key=lambda n: n['created'])
        tree_clips = links.get(key, [])
        # A frame node's id changes when the frame is saved as an image, so such a tree is known by its clip, which
        # keeps finding the tree (find_tree) after that.
        # (A piece's id changes with new cuts, so the whole take's is used.)
        tree_id = (next(c['id'] for c in tree_clips if not c['pending'] and not c.get('piece'))
                   if root['kind'] == 'virtual' else root['id'])
        result.append({'id': tree_id, 'root': root, 'nodes': node_ids, 'clips': tree_clips})
    return result


def label_key(node):
    """The image a node stands for, which stays the same through the node's life: a clip frame not yet saved
    already carries the id it will be saved under, and a deleted image's placeholder keeps the image's id.
    Pending nodes have none."""
    return node.get('asset_id') or node.get('frame_asset_id')


def pair_keys(nodes, clip):
    """The two image keys a clip joins, as stored for its pair. A pending end has no key."""
    return label_key(nodes[clip['source']]), label_key(nodes[clip['target']])


def mark_takes(nodes, clips, pairs, numbers, highest):
    """Number the takes between each pair of nodes and mark the preferred one, in place.

    Takes are the finished clips with the same start and end node. A take keeps the number it was first given
    (`numbers`, by clip id); a new take gets one more than the highest number its pair ever had (`highest`, by
    pair keys), so numbers never shift or repeat. Returns the new numbers to keep, as
    (clip id, start key, end key, number). The preferred take is the one saved in `pairs` while it still exists,
    otherwise the lowest-numbered take, so a new take never changes a chain on its own. Every clip of a pair,
    pending ones included, carries the pair's label choice."""
    groups, new = {}, []
    for clip in clips:
        # A trim path piece is a connection of its own (drawn dotted): one piece, frozen to its take, never numbered.
        if clip.get('piece'):
            clip.update(take=1, takes=1, preferred=True, pair_label_mode='stats', pair_label='')
            continue
        groups.setdefault((clip['source'], clip['target']), []).append(clip)
    for group in groups.values():
        takes = sorted((c for c in group if not c['pending']), key=lambda c: (c['created'], c['id']))
        keys = pair_keys(nodes, takes[0] if takes else group[0])
        stored = pairs.get(keys, {})
        top = max([highest.get(keys, 0)]+[numbers[c['id']] for c in takes if c['id'] in numbers])
        for clip in takes:
            if clip['id'] not in numbers:
                top += 1
                numbers[clip['id']] = top
                new.append((clip['id'], *keys, top))
        takes.sort(key=lambda c: numbers[c['id']])
        preferred = next((c for c in takes if c['id'] == stored.get('preferred_clip')), takes[0] if takes else None)
        for clip in takes:
            clip.update(take=numbers[clip['id']], takes=len(takes), preferred=clip is preferred)
        for clip in group:
            clip.update(pair_label_mode=stored.get('label_mode') or 'stats', pair_label=stored.get('label') or '')
    return new


def name_key(tree, nodes, names):
    """Where a tree's name is stored: under the oldest node that has a saved name, else under the root.

    Names are keyed by image identity (see label_key), so a tree keeps its name when its root image is
    deleted, and after a merge the older tree's name wins."""
    ordered = sorted((nodes[n] for n in tree['nodes']), key=lambda n: n['created'])
    return next((label_key(n) for n in ordered if label_key(n) in names), label_key(tree['root']))


def connection(clip):
    """Which connection a clip is drawn on: true takes share one per pair of nodes (solid), and each trim path piece
    is its own (dotted), so the same two nodes can have both."""
    piece = clip.get('piece')
    return (clip['source'], clip['target'], piece['clip'] if piece else None)


def summary(tree, nodes, names):
    # Pieces are parts of takes already counted, so clips and footage count whole takes only.
    finished = [c for c in tree['clips'] if not c['pending'] and not c.get('piece')]
    return {'id': tree['id'], 'name': names.get(name_key(tree, nodes, names)) or tree['root']['prompt'][:80] or 'Untitled tree',
            'thumbnail': tree['root']['thumbnail'], 'nodes': sum(1 for n in tree['nodes'] if nodes[n]['kind'] != 'pending'),
            'clips': len(finished), 'pending': sum(1 for c in tree['clips'] if c['pending']),
            'queued': sum(1 for c in tree['clips'] if c['pending'] and c['state'] == 'queued'),
            'unseen': sum(1 for c in finished if not c['seen']),
            'connections': len({connection(c) for c in tree['clips'] if not c['pending']}),
            'seconds': round(sum(c['seconds'] or 0 for c in finished), 1),
            'updated': max([nodes[n]['created'] for n in tree['nodes']]+[c['created'] for c in tree['clips']])}


def find_tree(all_trees, item_id):
    """The tree holding a node or a clip with this id."""
    return next((t for t in all_trees if item_id in t['nodes'] or any(c['id'] == item_id for c in t['clips'])), None)


def chain_errors(tree, clip_ids):
    """Why these clips, in this order, are not a chain that plays as one shot, or None if they are."""
    clips = {c['id']: c for c in tree['clips']}
    if not clip_ids:
        return 'Select at least one clip'
    for clip_id in clip_ids:
        if clip_id not in clips:
            return 'A clip in the chain is not in this tree'
        if clips[clip_id]['pending']:
            return 'A clip in the chain is still rendering'
    for before, after in zip(clip_ids, clip_ids[1:]):
        if clips[before]['target'] != clips[after]['source']:
            return 'Each clip must start on the image the previous one ends on'
    return None


def file_name(text):
    """Text made safe as a file name: letters, digits, dot, dash, underscore and space are kept."""
    safe = ''.join(ch if ch.isalnum() or ch in '._- ' else '_' for ch in text).strip(' .')
    return safe[:60] or 'image'


def chain_steps(tree, nodes, clip_ids):
    """A chain as saved: each step's clip and the image keys it joins, so a step whose take is deleted later can
    use another take between the same two images. The clips must be in the tree (see chain_errors)."""
    clips = {c['id']: c for c in tree['clips']}
    def step(i):
        found = {'clip': i, 'start_key': label_key(nodes[clips[i]['source']]), 'end_key': label_key(nodes[clips[i]['target']])}
        # A piece also records its take and exact frames, which say what played even if the split is removed later.
        piece = clips[i].get('piece')
        if piece:
            found |= {'take': piece['clip'], 'start_frame': piece['start_frame'], 'end_frame': piece['end_frame']}
        return found
    return [step(i) for i in clip_ids]


def tree_chains(tree, nodes, chains):
    """The saved chains that belong to a tree: those with a clip or an image in it, even after some were deleted. Each
    carries `resolved`, its steps as they play now (resolve_steps)."""
    clip_ids = {c['id'] for c in tree['clips']}
    keys = {label_key(nodes[n]) for n in tree['nodes']} - {None}
    return [c | {'resolved': resolve_steps(tree, nodes, c['steps'])} for c in chains
            if any(s['clip'] in clip_ids or s.get('start_key') in keys or s.get('end_key') in keys for s in c['steps'])]


def resolve_steps(tree, nodes, steps):
    """Saved chain steps as they play now. The one rule for reading a chain (opening it, listing it, a chain open in the
    builder when the tree changes): returns `{'steps': [...], 'notes': [...], 'cut'}`, each step `{'clip', 'from'}` with
    `from` the index of the saved step it came from, or a gap `{'clip': None, 'from', 'source', 'target', 'piece'}`.

    - A step whose clip is still in the tree stays as it is.
    - A piece step (a fixed range of one take: its saved `take`, `start_frame` and `end_frame`, or those read from its
      id) becomes that take's own pieces across the range, as cuts made since have divided it. Never another clip
      between the same images, since that would change footage chosen on purpose: with the take gone it is a gap.
    - A whole take that was deleted is replaced by the preferred take between the same two images, else a gap.
    Steps from the first one that cannot be placed at all (its images are no longer in this tree) are left out, with a
    note, and `cut` is true."""
    clips = {c['id']: c for c in tree['clips'] if not c['pending']}
    by_key = {label_key(nodes[n]): n for n in tree['nodes'] if label_key(nodes[n])}
    result, notes, cut = [], [], False
    for index, step in enumerate(steps):
        if step.get('clip') in clips:
            result.append({'clip': step['clip'], 'from': index})
            continue
        parsed = parse_piece_id(step.get('clip'))
        take = step.get('take') or (parsed and parsed[0])
        if take:
            low = step['start_frame'] if 'start_frame' in step else parsed[1]
            high = step['end_frame'] if 'end_frame' in step else parsed[2]
            pieces = sorted((c for c in clips.values() if (c.get('piece') or {}).get('clip') == take
                             and low <= c['piece']['start_frame'] and c['piece']['end_frame'] <= high),
                            key=lambda c: c['piece']['start_frame'])
            # The pieces must cover the range exactly, each starting on the frame the one before ends on.
            joined = [p['piece'] for p in pieces]
            if joined and joined[0]['start_frame'] == low and joined[-1]['end_frame'] == high and all(
                    b['start_frame'] == a['end_frame']-1 for a, b in zip(joined, joined[1:])):
                result.extend({'clip': p['id'], 'from': index} for p in pieces)
                continue
        source, target = by_key.get(step.get('start_key')), by_key.get(step.get('end_key'))
        if not source or not target:
            notes.append(f"Steps {index+1} to {len(steps)} could not be opened: step {index+1}'s clip was deleted and its images are no longer in this tree.")
            cut = True
            break
        if not take:
            takes = [c for c in clips.values() if c['source'] == source and c['target'] == target and not c.get('piece')]
            preferred = next((c for c in takes if c.get('preferred')), None)
            if preferred:
                result.append({'clip': preferred['id'], 'from': index})
                notes.append(f"Step {index+1}'s take was deleted, so it uses take {preferred['take']} instead.")
                continue
        result.append({'clip': None, 'from': index, 'source': source, 'target': target, 'piece': bool(take)})
    return {'steps': result, 'notes': notes, 'cut': cut}


def keyframe_names(tree, nodes):
    """Default names for a tree's images, used where no label was typed: Keyframe 1, Keyframe 2, ... in the order
    the images were made, so a new image gets the next number. Removing an image entirely renumbers the later ones."""
    ordered = sorted((nodes[n] for n in tree['nodes']), key=lambda n: (n['created'], n['id']))
    return {node['id']: f'Keyframe {number}' for number, node in enumerate(ordered, 1)}


def node_names(tree, nodes, labels):
    """Each node's name: its typed label, else its keyframe name."""
    defaults = keyframe_names(tree, nodes)
    return {n: labels.get(label_key(nodes[n])) or defaults[n] for n in tree['nodes']}


def plan_export(tree, nodes, selected, labels):
    """What Export selected writes: images and clips named after node names (labels or keyframe names), and a graph.

    Returns (images, clips, graph). `images` holds (node, name) for nodes with a picture; `clips` holds
    (clip, name) for finished clips. A clip is named after the nodes it joins, so the preferred take between
    two nodes is `A1-B1.mp4` and the other takes are `A1-B1-take<n>.mp4`, n being the take's number.
    Clips must have been through mark_takes."""
    selected = set(selected)
    in_tree = [nodes[n] for n in tree['nodes']]
    shown = node_names(tree, nodes, labels)
    # Every node gets a name, selected or not, because clip names use the names of both their ends.
    names, used = {}, set()
    for node in sorted(in_tree, key=lambda n: (n['created'], n['id'])):
        base = file_name(shown[node['id']])
        name, count = base, 2
        while name.lower() in used:
            name, count = f'{base}-{count}', count+1
        used.add(name.lower())
        names[node['id']] = name
    images, clips, skipped, clip_names = [], [], [], set()
    takes = {c['id']: c for c in tree['clips']}
    for node in in_tree:
        if node['id'] not in selected:
            continue
        if node['kind'] in ('image', 'virtual') and node['available']:
            images.append((node, names[node['id']]))
        else:
            reason = {'missing': 'deleted image', 'pending': 'still rendering'}.get(node['kind'], 'no saved frame')
            skipped.append({'id': node['id'], 'label': shown[node['id']], 'reason': reason})
    for clip in sorted(tree['clips'], key=lambda c: c['created']):
        if clip['id'] not in selected:
            continue
        if clip['pending']:
            skipped.append({'id': clip['id'], 'reason': 'still rendering'})
            continue
        piece = clip.get('piece')
        if piece:
            # A trim piece shares its two images with any true take between them: it is named after its take and frames.
            whole = takes.get(piece['clip'], {}).get('take', '')
            suffix = f'-piece-take{whole}-f{piece["start_frame"]}-{piece["end_frame"]-1}'
        else:
            suffix = '' if clip['preferred'] else f'-take{clip["take"]}'
        base = f'{names[clip["source"]]}-{names[clip["target"]]}{suffix}'
        # Never two clips under one file name, whatever the names above come to.
        name, count = base, 2
        while name.lower() in clip_names:
            name, count = f'{base}-{count}', count+1
        clip_names.add(name.lower())
        clips.append((clip, name))
    graph = {
        'nodes': [{'id': n['id'], 'label': shown[n['id']], 'file': f'images/{name}.png',
                   'prompt': n['prompt']} for n, name in images],
        'clips': [{'id': c['id'], 'from': c['source'], 'to': c['target'],
                   'from_label': shown[c['source']], 'to_label': shown[c['target']],
                   'file': f'clips/{name}.mp4', 'seconds': c['seconds'], 'prompt': c['prompt'],
                   'take': c['take'], 'takes': c['takes'], 'preferred': c['preferred'],
                   'connection_label': c['pair_label'] if c['pair_label_mode'] == 'custom' else '',
                   **({'piece': {'take_clip': c['piece']['clip'], 'start_frame': c['piece']['start_frame'],
                                 'end_frame': c['piece']['end_frame']}} if c.get('piece') else {})} for c, name in clips],
        'skipped': skipped,
    }
    return images, clips, graph


def split_users(split_id, clips, chains):
    """What keeps a split from being removed: clips and jobs that start or end on its image, other than its take's own
    pieces on either side of it, and saved chains through it. Returns readable reasons; none means it can be removed."""
    take = (parse_split_asset_id(split_id) or (None,))[0]
    users = [c for c in clips if split_id in (c.get('source_key'), c.get('target_key'))
             and (c.get('piece') or {}).get('clip') != take]
    reasons = []
    finished = sum(1 for c in users if not c['pending'])
    if finished:
        reasons.append('1 clip starts or ends on it' if finished == 1 else f'{finished} clips start or end on it')
    if len(users) > finished:
        waiting = len(users)-finished
        reasons.append('1 clip on the way uses it' if waiting == 1 else f'{waiting} clips on the way use it')
    named = [c['name'] for c in chains if any(split_id in (s.get('start_key'), s.get('end_key')) for s in c['steps'])]
    if named:
        reasons.append('saved chains go through it: '+', '.join(named))
    return reasons


def tree_groups(tree, nodes, groups):
    """The groups with members in this tree, as drawn: members as node ids, and a port for every outside node with clips
    into the group (inputs) and every outside node the group leads to (outputs), with any name typed for it."""
    by_key = {label_key(nodes[n]): n for n in tree['nodes'] if label_key(nodes[n])}
    found = []
    for group in groups:
        members = [by_key[k] for k in group['members'] if k in by_key]
        if not members:
            continue
        inside = set(members)
        def ports(outside):
            return [{'node': n, 'key': label_key(nodes[n]), 'name': group['ports'].get(label_key(nodes[n]) or '', '')}
                    for n in sorted(outside, key=lambda n: (nodes[n]['created'], n))]
        found.append({'id': group['id'], 'name': group['name'], 'collapsed': group['collapsed'], 'members': members, 'box': group.get('box'),
                      'inputs': ports({c['source'] for c in tree['clips'] if c['target'] in inside and c['source'] not in inside}),
                      'outputs': ports({c['target'] for c in tree['clips'] if c['source'] in inside and c['target'] not in inside})})
    return found
