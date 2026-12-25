import pytest
from fastapi.testclient import TestClient
from pixanvil_app.server import make_app
from test_app import Fake, HEADERS
from test_branches import add_image
from test_image_to_video import AnimateFake, picture

BASE='qwen_image_2.1_int8_convrot.safetensors'
TURBO='qwen_image_2.1_turbo_int8_convrot.safetensors'
AUTOGROW=['COMFY_AUTOGROW_V3',{'template':{'input':{'required':{'image':['IMAGE',{}]}},
                                           'names':[f'image_{n}' for n in range(1,17)],'min':0}}]


class QwenFake(AnimateFake):
    def info(self):
        info=super().info()
        info['UNETLoader']['input']['required']['unet_name'][0]+=[BASE,TURBO]
        info['VAELoader']['input']['required']['vae_name'][0].append('qwen_image_2.1_vae_bf16.safetensors')
        # As ComfyUI 0.45.4 lists them; the reference images are a list that grows, required but allowed to stay empty.
        info['TextEncodeQwenImage21']={'input':{'required':{'clip':['CLIP',{}],'prompt':['STRING',{}],'negative_prompt':['STRING',{}],
            'resolution':['INT',{}],'images':AUTOGROW},'optional':{'vae':['VAE',{}]}}}
        info['QwenImage21Cache']={'input':{'required':{'model':['MODEL',{}],'device':['COMBO',{}],'dtype':['COMBO',{}]}}}
        info['ManualSigmas']={'input':{'required':{'sigmas':['STRING',{}]}}}
        return info
    def history(self,prompt_id): return Fake.history(self,prompt_id)
    def download(self,output): return picture((1152,928),'PNG')


@pytest.fixture
def setup(tmp_path):
    Fake.submitted=[]; Fake.download_fail=False; Fake.submission_lost=False; AnimateFake.uploads=[]
    app=make_app(tmp_path,worker=False,client_factory=QwenFake)
    with TestClient(app) as client:
        yield app,client


def submit(client,workflow='qwen-image-21',**values):
    return client.post('/api/jobs',headers=HEADERS,json={'prompt':'put the person from <image1> in <image2>','workflow':workflow,**values})


def test_both_workflows_are_offered_with_their_own_model(setup):
    app,client=setup
    workflows={w['id']:w for w in client.get('/api/workflows').json()['items']}
    assert workflows['qwen-image-21']['models']==[BASE] and workflows['qwen-image-21']['available'],workflows['qwen-image-21']['issues']
    assert workflows['qwen-image-21-turbo']['models']==[TURBO] and workflows['qwen-image-21-turbo']['available']
    assert workflows['qwen-image-21']['reference_images']['tag']=='<image{n}>'
    assert workflows['qwen-image-21-turbo']['img2img'] is False


def test_base_makes_an_image_from_a_prompt_alone(setup):
    app,client=setup
    response=submit(client,width=1344,height=768)
    assert response.status_code==201,response.text
    job=response.json()['jobs'][0]; recipe,graph=job['recipe'],job['graph']
    assert (recipe['model'],recipe['steps'],recipe['cfg'],recipe['operation'])==(BASE,25,1,'txt2img')
    assert (graph['latent']['inputs']['width'],graph['latent']['inputs']['height'])==(1344,768)
    assert graph['sampler']['inputs']['model']==['cache',0] and graph['sampler']['inputs']['negative']==['cond',1]
    assert not any(key.startswith('images.') for key in graph['cond']['inputs'])


def test_reference_images_are_numbered_from_one_and_set_the_shape(setup):
    app,client=setup
    person,place=(add_image(client,color,name) for color,name in (((10,20,30),'person'),((200,180,40),'place')))
    response=submit(client,operation='ref2img',reference_asset_ids=[person['id'],place['id']])
    assert response.status_code==201,response.text
    job=response.json()['jobs'][0]; recipe,graph=job['recipe'],job['graph']
    # The 640 x 512 <image1> sets the shape, at about one megapixel, in multiples of 32. The node resizes the references itself.
    assert (recipe['width'],recipe['height'])==(graph['latent']['inputs']['width'],graph['latent']['inputs']['height'])==(1152,928)
    for index,item in enumerate(recipe['reference_inputs']):
        assert graph['cond']['inputs'][f'images.image_{index+1}']==[f'reference-image-{index}',0]
        assert graph[f'reference-image-{index}']['inputs']['image']=='pixanvil/'+item['name']
    assert not any(key.startswith('reference-size-') for key in graph)


def test_ten_references_are_accepted_and_eleven_are_not(setup):
    app,client=setup
    person=add_image(client,(10,20,30),'person')
    assert submit(client,operation='ref2img',reference_asset_ids=[person['id']]*10).status_code==201
    assert submit(client,operation='ref2img',reference_asset_ids=[person['id']]*11).status_code==422


def test_turbo_runs_its_fixed_eight_step_schedule(setup):
    app,client=setup
    response=submit(client,workflow='qwen-image-21-turbo',seed='1234')
    assert response.status_code==201,response.text
    job=response.json()['jobs'][0]; recipe,graph=job['recipe'],job['graph']
    assert (recipe['model'],recipe['steps'],recipe['cfg'])==(TURBO,8,1)
    assert graph['noise']['inputs']['noise_seed']==1234
    assert len(graph['sigmas']['inputs']['sigmas'].split(','))==9
    for values in ({'steps':12},{'cfg':3}):
        assert submit(client,workflow='qwen-image-21-turbo',**values).status_code==422,values


def test_turbo_offers_no_seed_variations_or_redraws(setup):
    app,client=setup
    assert submit(client,workflow='qwen-image-21-turbo').status_code==201
    for _ in range(3): app.state.engine.tick()
    made=client.get('/api/assets').json()['items'][0]
    assert made['recipe']['workflow']=='qwen-image-21-turbo'
    for operation,extra in (('variation',{'variation_seed':'5','variation_strength':.2}),('refine',{'denoise':.3})):
        response=submit(client,workflow='qwen-image-21-turbo',operation=operation,source_asset_id=made['id'],**extra)
        assert response.status_code==422,(operation,response.text)
        assert 'fixed schedule' in response.text
    # The base model, which samples with a KSampler, still makes variations of its own images.
    assert submit(client).status_code==201
    for _ in range(3): app.state.engine.tick()
    base=next(a for a in client.get('/api/assets').json()['items'] if a['recipe']['workflow']=='qwen-image-21')
    response=submit(client,operation='variation',source_asset_id=base['id'],variation_seed='5',variation_strength=.2)
    assert response.status_code==201,response.text
