from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from pixanvil_app import sequence
from pixanvil_app.server import make_app
from pixanvil_app.workflows import control_clip
from test_app import Fake, HEADERS
from test_branches import BranchFake, add_image, real_video, tree
from test_image_to_video import AnimateFake

MODEL='minimax_h3_ref2va_pruned_int8_convrot.safetensors'
WORKFLOW='minimax-h3-reference'


class ReferenceFake(BranchFake):
    def info(self):
        info=super().info()
        info['UNETLoader']['input']['required']['unet_name'][0].append(MODEL)
        # The nodes a clip that follows a video adds to the graph.
        info['LoadVideo']={'input':{'required':{'file':['COMBO',{'options':[]}]}}}
        info['GetVideoComponents']={'input':{'required':{'video':['VIDEO',{}]}}}
        info['Canny']={'input':{'required':{'image':['IMAGE',{}],'low_threshold':['FLOAT',{}],'high_threshold':['FLOAT',{}]}}}
        info['ModelPatchLoader']={'input':{'required':{'name':[['minimax_h3_fun_controlnet_union_2.0_pruned_int8_convrot.safetensors']]}}}
        info['MiniMaxH3FunControlNetApply']={'input':{'required':{'model':['MODEL',{}],'model_patch':['MODEL_PATCH',{}],'vae':['VAE',{}],
            'strength':['FLOAT',{}],'start_percent':['FLOAT',{}],'end_percent':['FLOAT',{}]}}}
        return info


@pytest.fixture
def setup(tmp_path):
    Fake.submitted=[]; Fake.download_fail=False; Fake.submission_lost=False; AnimateFake.uploads=[]
    app=make_app(tmp_path,worker=False,client_factory=ReferenceFake)
    with TestClient(app) as client:
        yield app,client


def submit(client,**values):
    return client.post('/api/jobs',headers=HEADERS,json={'prompt':'<Picture 1> walks through snow','workflow':WORKFLOW,**values})


def finish(app,job):
    for _ in range(4): app.state.engine.tick()
    assert app.state.store.job(job['id'])['state']=='complete'


def import_video(client,tmp_path,seconds=2,size='320x240'):
    source=tmp_path/'walk.mp4'
    real_video(source,seconds=seconds,sound=False,size=size)
    response=client.post('/api/assets/import-video',headers=HEADERS,files={'file':('walk.mp4',source.read_bytes(),'video/mp4')})
    assert response.status_code==201,response.text
    return response.json()


def test_reference_images_reach_the_model_in_prompt_order(setup):
    app,client=setup
    hero,place=add_image(client,(10,20,30),'hero'),add_image(client,(200,180,40),'place')
    response=submit(client,operation='ref2vid',reference_asset_ids=[hero['id'],place['id']])
    assert response.status_code==201,response.text
    job=response.json()['jobs'][0]; recipe,graph=job['recipe'],job['graph']
    assert (recipe['model'],recipe['steps'],recipe['frames'],recipe['parent_asset_id'])==(MODEL,4,124,hero['id'])
    names=[item['name'] for item in recipe['reference_inputs']]
    assert len(set(names))==2 and 'input_name' not in recipe
    for index,name in enumerate(names):
        assert graph[f'reference-image-{index}']['inputs']['image']=='pixanvil/'+name
        assert graph['cond']['inputs'][f'ref_images.ref_image_{index}']==[f'reference-image-{index}',0]
    assert graph['guider']['inputs']['model']==['turbo',0] and 'control' not in graph
    finish(app,job)
    assert sorted(AnimateFake.uploads)==sorted((item['name'],item['sha256']) for item in recipe['reference_inputs'])
    # The clip does not open on a reference image, so Branches does not draw it from one.
    assert client.get('/api/branches').json()['items']==[]


def test_reference_snapshots_are_released_with_their_job(setup):
    app,client=setup
    hero=add_image(client,(10,20,30),'hero')
    job=submit(client,operation='ref2vid',reference_asset_ids=[hero['id']]).json()['jobs'][0]
    inputs=Path(app.state.config.state)/'inputs'
    assert [p.name for p in inputs.iterdir()]==[job['recipe']['reference_inputs'][0]['name']]
    assert client.post(f'/api/jobs/{job["id"]}/cancel',headers=HEADERS).status_code==200
    assert client.delete(f'/api/jobs/{job["id"]}',headers=HEADERS).status_code==200
    assert list(inputs.iterdir())==[]


def test_reference_rejections(setup,tmp_path):
    app,client=setup
    hero=add_image(client,(10,20,30),'hero')
    video=import_video(client,tmp_path)
    for values in ({'operation':'ref2vid'},{},{'operation':'ref2vid','reference_asset_ids':['missing']},
                   {'operation':'ref2vid','reference_asset_ids':[hero['id']]*10},
                   {'operation':'ref2vid','reference_asset_ids':[video['id']]},
                   {'operation':'ref2vid','reference_asset_ids':[hero['id']],'source_asset_id':hero['id']},
                   {'operation':'ref2vid','reference_asset_ids':[hero['id']],'workflow':'minimax-h3-video'},
                   {'operation':'img2vid','source_asset_id':hero['id'],'reference_asset_ids':[hero['id']]},
                   {'operation':'img2vid','source_asset_id':hero['id']}):
        assert submit(client,**values).status_code==422,values
    assert not app.state.store.jobs()


def test_a_clip_can_follow_a_video(setup,tmp_path):
    app,client=setup
    video=import_video(client,tmp_path)
    hero=add_image(client,(10,20,30),'hero')
    response=submit(client,operation='vid2vid',source_asset_id=video['id'],reference_asset_ids=[hero['id']])
    assert response.status_code==201,response.text
    job=response.json()['jobs'][0]; recipe,graph=job['recipe'],job['graph']
    # The canvas takes the 4:3 source's shape; two seconds is shorter than the model's shortest clip.
    assert (recipe['width'],recipe['height'],recipe['frames'],recipe['control'],recipe['parent_asset_id'])==(704,576,56,'canny',video['id'])
    assert recipe['input_name'].endswith('.mp4') and graph['control-video']['inputs']['file']=='pixanvil/'+recipe['input_name']
    assert graph['control-frames']['class_type']=='Canny' and graph['control']['inputs']['control_video']==['control-frames',0]
    assert graph['sigmas']['inputs']['model']==graph['guider']['inputs']['model']==['control',0]
    assert graph['cond']['inputs']['ref_images.ref_image_0']==['reference-image-0',0]
    # What SPARK is sent is the source cut to the clip: its canvas, at the model's frame rate.
    staged=sequence.probe(Path(app.state.config.state)/'inputs'/recipe['input_name'])
    assert (staged.width,staged.height,staged.fps,staged.audio)==(704,576,24.0,False)
    finish(app,job)
    assert sorted(name for name,_ in AnimateFake.uploads)==sorted([recipe['input_name'],recipe['reference_inputs'][0]['name']])
    # The source video's tree still holds only the source: the new clip is not drawn as starting on it.
    assert [c['id'] for c in tree(client,video['id'])['clips']]==[video['id']]


def test_following_a_video_needs_a_video_and_a_workflow_that_can(setup,tmp_path):
    app,client=setup
    hero=add_image(client,(10,20,30),'hero')
    video=import_video(client,tmp_path)
    for values in ({'source_asset_id':hero['id']},{'source_asset_id':None},{'source_asset_id':'missing'},
                   {'source_asset_id':video['id'],'workflow':'minimax-h3-video'},{'source_asset_id':video['id'],'control':'depth'}):
        assert submit(client,operation='vid2vid',**values).status_code==422,values
    assert not app.state.store.jobs()


def test_a_followed_clip_is_as_long_as_its_source_within_what_the_model_accepts():
    data={'workflow':WORKFLOW,'source_size':[1920,1080],'width':None,'height':None,'frames':None}
    assert control_clip(data,5.2)==(832,448,124,24)
    assert control_clip(data,7.0)[2]==158      # 168 frames of source: the longest accepted length that fits is 17*9+5
    assert control_clip(data,60.0)[2]==362     # never longer than the model's longest clip
    assert control_clip(data|{'width':768,'height':768,'frames':90},60.0)==(768,768,90,24)
    with pytest.raises(ValueError): control_clip(data|{'workflow':'minimax-h3-video'},5.0)
