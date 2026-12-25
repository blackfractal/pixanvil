import pytest
from fastapi.testclient import TestClient
from pixanvil_app.server import make_app
from test_app import Fake, HEADERS
from test_branches import add_image
from test_flux3_klein import KleinFake
from test_image_to_video import AnimateFake

MODEL='flux-2-klein-4b.safetensors'


class Klein2Fake(KleinFake):
    def info(self):
        info=super().info()
        info['UNETLoader']['input']['required']['unet_name'][0]+=[MODEL,'flux-2-klein-base-4b.safetensors']
        return info


@pytest.fixture
def client(tmp_path):
    Fake.submitted=[]; Fake.download_fail=False; Fake.submission_lost=False; AnimateFake.uploads=[]
    with TestClient(make_app(tmp_path,worker=False,client_factory=Klein2Fake)) as client:
        yield client


def submit(client,**values):
    return client.post('/api/jobs',headers=HEADERS,json={'prompt':'a tide pool at night','workflow':'flux2-klein',**values})


def test_finds_the_distilled_model_and_not_the_base(client):
    workflow=next(w for w in client.get('/api/workflows').json()['items'] if w['id']=='flux2-klein')
    assert workflow['models']==[MODEL] and workflow['available'],workflow['issues']


def test_makes_an_image_in_four_steps_from_a_prompt_alone(client):
    response=submit(client,width=1344,height=768)
    assert response.status_code==201,response.text
    job=response.json()['jobs'][0]; recipe,graph=job['recipe'],job['graph']
    assert (recipe['model'],recipe['steps'],recipe['cfg'],recipe['operation'])==(MODEL,4,1,'txt2img')
    assert graph['text-encoder']['inputs']['type']=='flux2'
    assert submit(client,negative='blurry').status_code==422


def test_takes_up_to_four_references(client):
    image=add_image(client,(10,20,30),'card')
    response=submit(client,operation='ref2img',reference_asset_ids=[image['id']]*4)
    assert response.status_code==201,response.text
    assert response.json()['jobs'][0]['graph']['refs']['inputs']['images.image3']==['reference-image-3',0]
    assert submit(client,operation='ref2img',reference_asset_ids=[image['id']]*5).status_code==422
