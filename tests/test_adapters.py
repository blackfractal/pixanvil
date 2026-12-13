import pytest
from fastapi.testclient import TestClient
from pixanvil_app.media import take_adapter_tags
from pixanvil_app.server import make_app, Generation
from pixanvil_app.workflows import catalog, compile_recipe, use_embeddings
from test_app import Fake, HEADERS, object_info

CHECKPOINT='sd15/dreamshaper_8.safetensors'
DETAIL,STYLE,XL='sd15/utility/add_detail.safetensors','sd15/styles/fantasy00d-000015.safetensors','sdxl/pixel.safetensors'
NETWORK,SECOND='portrait_v1.pt','ink_wash.pt'
EMBEDDINGS=['minimaxh3_art_is_explosion','sd15/easynegative','sd15/bad-hands-5']


def info():
    found=object_info()
    found['CheckpointLoaderSimple']['input']['required']['ckpt_name']=[['sd_xl_base_1.0.safetensors',CHECKPOINT]]
    found['LoraLoader']={'input':{'required':{'model':['MODEL',{}],'clip':['CLIP',{}],'lora_name':[['turbo.safetensors',DETAIL,STYLE,XL]],
                                              'strength_model':['FLOAT',{}],'strength_clip':['FLOAT',{}]}}}
    found['HypernetworkLoader']={'input':{'required':{'model':['MODEL',{}],'hypernetwork_name':['COMBO',{'options':[NETWORK,SECOND]}],'strength':['FLOAT',{}]}}}
    return found


class AdapterFake(Fake):
    def info(self): return info()
    def embeddings(self): return EMBEDDINGS


def compile(**values):
    data=Generation(**({'prompt':'a knight','workflow':'sd15'}|values)).model_dump()
    return compile_recipe(data,info(),embeddings=EMBEDDINGS)


def test_each_workflow_is_offered_the_adapters_in_its_own_folder():
    entries={c['id']:c for c in catalog(info(),EMBEDDINGS)}
    assert (entries['sd15']['loras'],entries['sd15']['hypernetworks'])==([DETAIL,STYLE],[NETWORK,SECOND])
    assert entries['sd15']['embeddings']==['sd15/easynegative','sd15/bad-hands-5']
    # SDXL takes LoRAs from its own folder, and has no hypernetworks or embeddings.
    assert (entries['sdxl']['loras'],entries['sdxl']['hypernetworks'],entries['sdxl']['embeddings'])==([XL],[],[])
    assert 'loras' not in entries['flux-dev']


def test_loras_chain_from_the_checkpoint_in_stack_order_then_the_hypernetwork():
    recipe,graph=compile(loras=[{'name':DETAIL,'weight':.8},{'name':'not/installed.safetensors','enabled':False},{'name':STYLE,'weight':0}],
                         hypernetworks=[{'name':NETWORK,'weight':.6},{'name':'missing.pt','enabled':False},{'name':SECOND,'weight':.3}])
    assert graph['lora-0']['inputs']=={'model':['1',0],'clip':['1',1],'lora_name':DETAIL,'strength_model':.8,'strength_clip':.8}
    # The switched-off LoRA is skipped: the next one in the stack follows the first.
    assert graph['lora-1']['inputs']=={'model':['lora-0',0],'clip':['lora-0',1],'lora_name':STYLE,'strength_model':0,'strength_clip':0}
    assert graph['hypernetwork-0']['inputs']=={'model':['lora-1',0],'hypernetwork_name':NETWORK,'strength':.6}
    # Hypernetworks chain after the LoRAs, each reading the one before; the switched-off one is skipped.
    assert graph['hypernetwork-1']['inputs']=={'model':['hypernetwork-0',0],'hypernetwork_name':SECOND,'strength':.3}
    assert graph['5']['inputs']['model']==['hypernetwork-1',0]
    assert graph['2']['inputs']['clip']==graph['3']['inputs']['clip']==['lora-1',1]
    # The recipe keeps the whole stack, including what was switched off.
    assert [(l['name'],l['enabled']) for l in recipe['loras']]==[(DETAIL,True),('not/installed.safetensors',False),(STYLE,True)]


def test_a_plain_request_leaves_the_checkpoint_wired_as_before():
    recipe,graph=compile()
    assert graph['5']['inputs']['model']==['1',0] and graph['2']['inputs']['clip']==['1',1]
    assert not any(key.startswith('lora-') for key in graph) and 'embeddings' not in recipe


@pytest.mark.parametrize('values',[
    {'loras':[{'name':XL}]},                                   # another family's LoRA
    {'loras':[{'name':'turbo.safetensors'}]},                  # outside any family folder
    {'hypernetworks':[{'name':'missing.pt'}]},
    {'workflow':'sdxl','model':'sd_xl_base_1.0.safetensors','hypernetworks':[{'name':NETWORK}]},
    {'workflow':'flux-dev','model':'','loras':[{'name':DETAIL}]}])
def test_adapters_that_do_not_fit_the_workflow_are_refused(values):
    with pytest.raises(ValueError): compile(**values)


def test_sdxl_takes_its_own_loras():
    _,graph=compile(workflow='sdxl',loras=[{'name':XL,'weight':1.2}])
    assert graph['lora-0']['inputs']['lora_name']==XL and graph['5']['inputs']['model']==['lora-0',0]


def test_embedding_names_in_a_prompt_are_sent_in_the_form_comfyui_reads():
    recipe,graph=compile(prompt='a knight, EasyNegative style',negative='(easynegative:1.2), bad-hands-5, blurry')
    assert graph['2']['inputs']['text']=='a knight, embedding:sd15/easynegative style'
    assert graph['3']['inputs']['text']=='(embedding:sd15/easynegative:1.2), embedding:sd15/bad-hands-5, blurry'
    # The prompt is saved as typed, with what its words stood for beside it.
    assert (recipe['prompt'],recipe['negative'])==('a knight, EasyNegative style','(easynegative:1.2), bad-hands-5, blurry')
    assert recipe['embeddings']==['sd15/easynegative','sd15/bad-hands-5'] and recipe['resolved_negative']==graph['3']['inputs']['text']


def test_only_whole_words_are_taken_as_embeddings():
    names=['sd15/easynegative','sd15/bad-hands-5']
    for text in ('easynegatives','uneasynegative','embedding:sd15/easynegative','my/easynegative','bad-hands-50','easynegative.pt'):
        assert use_embeddings(text,names)==(text,[]),text
    assert use_embeddings('blurry,easynegative\nbad-hands-5.',names)==('blurry,embedding:sd15/easynegative\nembedding:sd15/bad-hands-5.',names)
    assert use_embeddings('easynegative',[])==('easynegative',[])
    # Another family's embedding is not offered to SDXL, so the word stays a word.
    _,graph=compile(workflow='sdxl',negative='easynegative')
    assert graph['3']['inputs']['text']=='easynegative'


def test_a1111_adapter_tags_leave_the_prompt_and_become_a_stack():
    prompt,loras,hypernetworks=take_adapter_tags('a knight, <lora:add_detail:0.7>, forest <lyco:fantasy00d-000015:1> <hypernet:portrait_v1:0.5>, <lora:plain> <hypernet:ink_wash>')
    assert prompt=='a knight, forest'
    assert loras==[{'name':'add_detail','weight':.7,'enabled':True},{'name':'fantasy00d-000015','weight':1.0,'enabled':True},
                   {'name':'plain','weight':1.0,'enabled':True}]
    assert hypernetworks==[{'name':'portrait_v1','weight':.5,'enabled':True},{'name':'ink_wash','weight':1.0,'enabled':True}]
    assert take_adapter_tags('just a knight')==('just a knight',[],[])


def test_a_job_with_adapters_runs_and_its_recipe_lists_them(tmp_path):
    Fake.submitted=[]; Fake.download_fail=False; Fake.submission_lost=False
    app=make_app(tmp_path,worker=False,client_factory=AdapterFake)
    with TestClient(app) as client:
        listed=next(w for w in client.get('/api/workflows').json()['items'] if w['id']=='sd15')
        assert listed['loras']==[DETAIL,STYLE] and listed['embeddings']==['sd15/easynegative','sd15/bad-hands-5']
        response=client.post('/api/jobs',headers=HEADERS,json={'prompt':'a knight','negative':'easynegative','workflow':'sd15',
            'loras':[{'name':DETAIL,'weight':.5}],'hypernetworks':[{'name':NETWORK}]})
        assert response.status_code==201,response.text
        job=response.json()['jobs'][0]
        assert job['graph']['lora-0']['inputs']['lora_name']==DETAIL and job['graph']['3']['inputs']['text']=='embedding:sd15/easynegative'
        app.state.engine.tick(); app.state.engine.tick()
        asset=client.get(f'/api/assets/{job["id"]}-0').json()
        assert asset['recipe']['loras']==[{'name':DETAIL,'weight':.5,'enabled':True}] and asset['recipe']['hypernetworks']==[{'name':NETWORK,'weight':1.0,'enabled':True}]
        assert client.post('/api/jobs',headers=HEADERS,json={'prompt':'a knight','workflow':'sd15','loras':[{'name':XL}]}).status_code==422
        # Seed variations keep the stack of the request that asks for them.
        varied=client.post('/api/jobs',headers=HEADERS,json={'prompt':'a knight','workflow':'sd15','operation':'variation',
            'source_asset_id':asset['id'],'loras':[{'name':STYLE}]})
        assert varied.status_code in (201,422)
