# One-off, offline: reference token ids for tokenizer_reference.json. Run with
#   uv run --with tokenizers --with sentencepiece python -I make_tokenizer_reference.py
# next to the published siglip2 tokenizer.json and tokenizer.model (the paths
# below are where the author had them). It checks that the HF fast tokenizer
# (tokenizer.json) and sentencepiece (tokenizer.model) agree before writing ids.
import json,sys
from tokenizers import Tokenizer
import sentencepiece as spm
d="data/models/siglip2_base/"
tj=Tokenizer.from_file("spike/assets/models/siglip2/tokenizer.json")
sp=spm.SentencePieceProcessor(model_file=d+"tokenizer.model")
strs=["a photo of a cat sitting on a sofa","a sunset over the sea at the beach","snow-capped mountains and a lake","A Group of Men sitting around a table, in a meeting!","a man giving a speech at a podium","a portrait of a man in a suit with an american flag","","dog","Grandma's 80th birthday party (2019)","photo of café crêpes and naïve résumé","日本の桜 cherry blossoms in Tokyo","two kids playing in the snow   with  extra   spaces","50% off @ the beach, #summer 2021 — fun?","a b c d e f g h i j k l m n o p q r s t u v w x y z 1 2 3 4 5 6 7 8 9 0 a b c d e f g h i j k l m n o p q r s t u v w x y z 1 2 3 4 5 6 7 8 9 0","line one\nline two","emoji 😀 party"]
out=[]
for s in strs:
    low=s.lower()
    a=tj.encode(low).ids          # padded (pad id 0) and truncated to 64 by the published config
    b=sp.encode(low)+[1]          # untruncated, with <eos>
    unp=a
    while unp and unp[-1]==0: unp=unp[:-1]
    if len(b)<=64 and unp!=b: print("MISMATCH between tokenizers/sentencepiece:",repr(s),unp,b,file=sys.stderr)
    p64=(b if len(b)<=64 else b[:63]+[1]); p64=p64+[0]*(64-len(p64))
    if len(b)<=64 and a!=p64: print("PAD MISMATCH",repr(s),file=sys.stderr)
    out.append({"text":s,"ids":b,"padded64":p64})
json.dump(out,open("tokenizer_reference.json","w"),ensure_ascii=False,indent=1)
print(len(out))
