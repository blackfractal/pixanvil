"""Fine-tuned checkpoints and LoRAs from Civitai for Qwen-Image 2.1 and FLUX 3 Klein: the folder decides the workflow."""
from pixanvil_app.server import Generation
from pixanvil_app.workflows import catalog, compile_recipe
from test_flux3_klein import KleinFake
from test_qwen_image import QwenFake

KLEIN_TUNE,KLEIN_BASE_TUNE='flux3-klein/kleinRealism_v2.safetensors','flux3-klein-base/kleinBaseArt_v1.safetensors'
QWEN_TUNE,QWEN_TURBO_TUNE='qwen-image-21/finalCut_25step.safetensors','qwen-image-21-turbo/fastReal.safetensors'
SDXL_TUNE='sdxl/juggernautXL_v9.safetensors'
KLEIN_DISTILLED_LORA,KLEIN_BASE_LORA='flux3-klein/distilled/moreReal.safetensors','flux3-klein/base/pastel.safetensors'
QWEN_LORA,SD_LORA='qwen-image-21/ultraReal.safetensors','sd15/utility/add_detail.safetensors'


def info():
    found=KleinFake('x').info()
    for name,value in QwenFake('x').info().items(): found.setdefault(name,value)
    found['UNETLoader']['input']['required']['unet_name'][0]+=['qwen_image_2.1_int8_convrot.safetensors','qwen_image_2.1_turbo_int8_convrot.safetensors',
                                                                KLEIN_TUNE,KLEIN_BASE_TUNE,QWEN_TUNE,QWEN_TURBO_TUNE]
    found['VAELoader']['input']['required']['vae_name'][0].append('qwen_image_2.1_vae_bf16.safetensors')
    found['CheckpointLoaderSimple']['input']['required']['ckpt_name']=[['sd_xl_base_1.0.safetensors',SDXL_TUNE,'sd15/dreamshaper_8.safetensors']]
    loras=[KLEIN_DISTILLED_LORA,KLEIN_BASE_LORA,QWEN_LORA,SD_LORA]
    found['LoraLoader']={'input':{'required':{'model':['MODEL',{}],'clip':['CLIP',{}],'lora_name':[loras],
                                              'strength_model':['FLOAT',{}],'strength_clip':['FLOAT',{}]}}}
    found['LoraLoaderModelOnly']={'input':{'required':{'model':['MODEL',{}],'lora_name':[loras],'strength_model':['FLOAT',{}]}}}
    return found


def compile(**values):
    data=Generation(**({'prompt':'a lighthouse at dusk'}|values)).model_dump()
    return compile_recipe(data,info())


def test_a_fine_tune_in_a_family_folder_is_listed_whatever_its_name():
    entries={c['id']:c for c in catalog(info())}
    assert KLEIN_TUNE in entries['flux3-klein']['models'] and KLEIN_TUNE not in entries['flux3-klein-base']['models']
    assert KLEIN_BASE_TUNE in entries['flux3-klein-base']['models'] and KLEIN_BASE_TUNE not in entries['flux3-klein']['models']
    assert QWEN_TUNE in entries['qwen-image-21']['models'] and QWEN_TUNE not in entries['qwen-image-21-turbo']['models']
    assert QWEN_TURBO_TUNE in entries['qwen-image-21-turbo']['models'] and QWEN_TURBO_TUNE not in entries['qwen-image-21']['models']
    assert SDXL_TUNE in entries['sdxl']['models']
    recipe,graph=compile(workflow='flux3-klein',model=KLEIN_TUNE)
    assert graph['unet']['inputs']['unet_name']==KLEIN_TUNE


def test_each_family_is_offered_its_own_loras_both_klein_kinds_to_both_klein_workflows():
    entries={c['id']:c for c in catalog(info())}
    for workflow in ('flux3-klein','flux3-klein-base'):
        assert entries[workflow]['loras']==[KLEIN_DISTILLED_LORA,KLEIN_BASE_LORA]
    for workflow in ('qwen-image-21','qwen-image-21-turbo'):
        assert entries[workflow]['loras']==[QWEN_LORA]
    assert entries['flux3-klein']['hypernetworks']==[] and entries['flux3-klein']['embeddings']==[]


def test_klein_loras_patch_the_model_only_in_stack_order():
    recipe,graph=compile(workflow='flux3-klein',loras=[{'name':KLEIN_DISTILLED_LORA,'weight':.8},{'name':KLEIN_BASE_LORA,'weight':.5},
                                                      {'name':KLEIN_BASE_LORA,'weight':1,'enabled':False}])
    assert graph['lora-0']=={'class_type':'LoraLoaderModelOnly','inputs':{'model':['unet',0],'lora_name':KLEIN_DISTILLED_LORA,'strength_model':.8}}
    assert graph['lora-1']['inputs']['model']==['lora-0',0] and graph['lora-1']['inputs']['strength_model']==.5
    assert 'lora-2' not in graph and graph['sampler']['inputs']['model']==['lora-1',0]
    # The text encoder is untouched.
    assert graph['prompt']['inputs']['clip']==['text-encoder',0]
    assert len(recipe['loras'])==3


def test_qwen_loras_sit_before_the_cache_in_base_and_turbo():
    for workflow in ('qwen-image-21','qwen-image-21-turbo'):
        recipe,graph=compile(workflow=workflow,loras=[{'name':QWEN_LORA,'weight':1}])
        assert graph['lora-0']['class_type']=='LoraLoaderModelOnly' and graph['lora-0']['inputs']['model']==['unet',0]
        assert graph['cache']['inputs']['model']==['lora-0',0]


def test_a_lora_from_another_family_is_refused_and_sd_loras_still_patch_the_text_encoder():
    try:
        compile(workflow='flux3-klein',loras=[{'name':QWEN_LORA,'weight':1}])
        raise AssertionError('a Qwen LoRA was accepted on Klein')
    except ValueError as error:
        assert 'not installed for this workflow' in str(error)
    recipe,graph=compile(workflow='sd15',loras=[{'name':SD_LORA,'weight':.7}])
    assert graph['lora-0']['class_type']=='LoraLoader' and graph['lora-0']['inputs']['strength_clip']==.7
