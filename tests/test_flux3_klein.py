import pytest
from fastapi.testclient import TestClient
from pixanvil_app.server import make_app
from test_app import Fake, HEADERS
from test_branches import add_image
from test_image_to_video import AnimateFake, picture

DISTILLED='flux3-image-klein-int8-convrot.safetensors'
BASE='flux3-image-klein-base-int8-convrot.safetensors'


class KleinFake(AnimateFake):
    def info(self):
        info=super().info()
        info['UNETLoader']['input']['required']['unet_name'][0]+=[DISTILLED,BASE]
        info['VAELoader']['input']['required']['vae_name'][0].append('flux2-vae.safetensors')
        # As ComfyUI 0.45.4 lists them.
        info['ReferenceMultiLatent']={'input':{'required':{'positive':['CONDITIONING',{}],
            'resolution':['COMFY_DYNAMICCOMBO_V3',{'options':[{'key':'keep resolution','inputs':{'required':{}}},
                {'key':'resize','inputs':{'required':{'megapixels':['FLOAT',{}]}}}]}]},
            'optional':{'negative':['CONDITIONING',{}],'vae':['VAE',{}],
                'images':['COMFY_AUTOGROW_V3',{'template':{'input':{'required':{},'optional':{'image':['IMAGE',{}]}},'prefix':'image','min':1,'max':100}}]}}}
        info['EmptyFlux2LatentImage']={'input':{'required':{'width':['INT',{}],'height':['INT',{}],'batch_size':['INT',{}]}}}
        return info
    def history(self,prompt_id): return Fake.history(self,prompt_id)
    def download(self,output): return picture((1152,928),'PNG')


@pytest.fixture
def setup(tmp_path):
    Fake.submitted=[]; Fake.download_fail=False; Fake.submission_lost=False; AnimateFake.uploads=[]
    app=make_app(tmp_path,worker=False,client_factory=KleinFake)
    with TestClient(app) as client:
        yield app,client


def submit(client,workflow='flux3-klein',**values):
    return client.post('/api/jobs',headers=HEADERS,json={'prompt':'put the person from <ref_image_0> in <ref_image_1>','workflow':workflow,**values})


def test_distilled_and_base_each_find_their_own_model(setup):
    app,client=setup
    workflows={w['id']:w for w in client.get('/api/workflows').json()['items']}
    assert workflows['flux3-klein']['models']==[DISTILLED] and workflows['flux3-klein']['available'],workflows['flux3-klein']['issues']
    assert workflows['flux3-klein-base']['models']==[BASE] and workflows['flux3-klein-base']['available']
    assert (workflows['flux3-klein']['reference_images']['tag'],workflows['flux3-klein']['reference_images']['tag_start'])==('<ref_image_{n}>',0)


def test_distilled_makes_an_image_from_a_prompt_alone(setup):
    app,client=setup
    response=submit(client,width=1344,height=768)
    assert response.status_code==201,response.text
    job=response.json()['jobs'][0]; recipe,graph=job['recipe'],job['graph']
    assert (recipe['model'],recipe['steps'],recipe['cfg'],recipe['operation'])==(DISTILLED,16,1,'txt2img')
    assert (graph['latent']['inputs']['width'],graph['latent']['inputs']['height'])==(1344,768)
    assert graph['refs']['inputs']['resolution']=='resize' and graph['refs']['inputs']['resolution.megapixels']==1.0
    assert graph['sampler']['inputs']['positive']==['refs',0] and graph['negative']['class_type']=='ConditioningZeroOut'
    assert submit(client,negative='blurry').status_code==422


def test_references_are_numbered_from_zero_and_set_the_shape(setup):
    app,client=setup
    person,place=(add_image(client,color,name) for color,name in (((10,20,30),'person'),((200,180,40),'place')))
    response=submit(client,operation='ref2img',reference_asset_ids=[person['id'],place['id']])
    assert response.status_code==201,response.text
    job=response.json()['jobs'][0]; recipe,graph=job['recipe'],job['graph']
    # The 640 x 512 <ref_image_0> sets the shape, at about one megapixel, in multiples of 16.
    assert (recipe['width'],recipe['height'])==(graph['latent']['inputs']['width'],graph['latent']['inputs']['height'])==(1152,912)
    for index in range(2):
        assert graph['refs']['inputs'][f'images.image{index}']==[f'reference-image-{index}',0]
    assert submit(client,operation='ref2img',reference_asset_ids=[person['id']]*10).status_code==201


def test_base_takes_a_negative_prompt_at_fifty_steps(setup):
    app,client=setup
    response=submit(client,workflow='flux3-klein-base',negative='blurry, watermark')
    assert response.status_code==201,response.text
    job=response.json()['jobs'][0]; recipe,graph=job['recipe'],job['graph']
    assert (recipe['model'],recipe['steps'],recipe['cfg'])==(BASE,50,3.5)
    assert graph['negative']['inputs']['text']=='blurry, watermark' and graph['refs']['inputs']['negative']==['negative',0]
