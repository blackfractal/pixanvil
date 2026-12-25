import pytest
from fastapi.testclient import TestClient
from pixanvil_app.server import make_app
from test_app import Fake, HEADERS
from test_branches import add_image
from test_image_to_video import AnimateFake, picture

MODEL='minimax_h3_image_pruned_int8_convrot.safetensors'
WORKFLOW='minimax-h3-image'


class ReferenceImageFake(AnimateFake):
    def info(self):
        info=super().info()
        info['UNETLoader']['input']['required']['unet_name'][0].append(MODEL)
        info['VAELoader']['input']['required']['vae_name'][0].append('minimax_h3_image_vae_fp16.safetensors')
        info['ImageScaleToTotalPixels']={'input':{'required':{'image':['IMAGE',{}],'upscale_method':['COMBO',{}],
            'megapixels':['FLOAT',{}],'resolution_steps':['INT',{}]}}}
        return info
    def history(self,prompt_id): return Fake.history(self,prompt_id)
    def download(self,output): return picture((2304,1856),'PNG')


@pytest.fixture
def setup(tmp_path):
    Fake.submitted=[]; Fake.download_fail=False; Fake.submission_lost=False; AnimateFake.uploads=[]
    app=make_app(tmp_path,worker=False,client_factory=ReferenceImageFake)
    with TestClient(app) as client:
        yield app,client


def submit(client,**values):
    return client.post('/api/jobs',headers=HEADERS,json={'prompt':'put the person from <Picture 1> in <Picture 2>, posed like <Picture 3>',
                                                         'workflow':WORKFLOW,**values})


def test_an_image_from_a_prompt_alone_uses_the_large_canvas(setup):
    app,client=setup
    response=submit(client,width=2752,height=1536)
    assert response.status_code==201,response.text
    job=response.json()['jobs'][0]; recipe,graph=job['recipe'],job['graph']
    assert (recipe['model'],recipe['steps'],recipe['cfg'],recipe['operation'])==(MODEL,6,1,'txt2img')
    assert (graph['cond']['inputs']['width'],graph['cond']['inputs']['height'])==(2752,1536)
    assert not any(name.startswith('reference-') for name in graph)


def test_reference_images_reach_the_model_resized_and_numbered_from_one(setup):
    app,client=setup
    person,place,pose=(add_image(client,color,name) for color,name in (((10,20,30),'person'),((200,180,40),'place'),((90,90,90),'pose')))
    response=submit(client,operation='ref2img',reference_asset_ids=[person['id'],place['id'],pose['id']])
    assert response.status_code==201,response.text
    job=response.json()['jobs'][0]; recipe,graph=job['recipe'],job['graph']
    assert (recipe['parent_asset_id'],recipe['operation'])==(person['id'],'ref2img') and 'input_name' not in recipe
    # The 640 x 512 <Picture 1> sets the shape, at the 2048 x 2048 area ComfyUI calls 4 megapixels, in multiples of 32.
    assert (recipe['width'],recipe['height'])==(graph['cond']['inputs']['width'],graph['cond']['inputs']['height'])==(2304,1824)
    for index,item in enumerate(recipe['reference_inputs']):
        assert graph[f'reference-image-{index}']['inputs']['image']=='pixanvil/'+item['name']
        assert graph[f'reference-size-{index}']['inputs']['image']==[f'reference-image-{index}',0]
        assert graph['cond']['inputs'][f'images.image_{index+1}']==[f'reference-size-{index}',0]
    for _ in range(3): app.state.engine.tick()
    assert sorted(AnimateFake.uploads)==sorted((item['name'],item['sha256']) for item in recipe['reference_inputs'])
    result=next(a for a in client.get('/api/assets').json()['items'] if a['id'] not in (person['id'],place['id'],pose['id']))
    assert (result['width'],result['height'])==(2304,1856)


def test_reference_image_rejections(setup):
    app,client=setup
    person=add_image(client,(10,20,30),'person')
    for values in ({'operation':'ref2img'},
                   {'operation':'ref2img','reference_asset_ids':[person['id']]*10},
                   {'operation':'ref2img','reference_asset_ids':[person['id']],'source_asset_id':person['id']},
                   {'operation':'ref2img','reference_asset_ids':[person['id']],'workflow':'flux-dev'},
                   {'operation':'ref2vid','reference_asset_ids':[person['id']]},
                   {'reference_asset_ids':[person['id']]},
                   {'width':4160,'height':2048}):
        assert submit(client,**values).status_code==422,values
    # Other image workflows keep their own largest canvas.
    assert submit(client,workflow='flux-dev',width=2048,height=2048).status_code==422
    assert not app.state.store.jobs()
