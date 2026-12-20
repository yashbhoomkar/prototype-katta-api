import sys,importlib.util
def apply(INS):
    for f,items in INS.items():
        L=open(f).read().split('\n')
        for anchor,comment in items:
            hits=[i for i,l in enumerate(L) if l.lstrip().startswith(anchor)]
            if not hits: print('MISS',f,anchor); continue
            if len(hits)>1: print('MULTI',f,anchor,len(hits))
            i=hits[0]
            ind=L[i][:len(L[i])-len(L[i].lstrip())]
            c=comment if isinstance(comment,list) else [comment]
            pre=L[i-1].strip() if i>0 else ''
            L[i:i]=[ind+('# ' if f.endswith('.py') else '// ')+x for x in c]
        open(f,'w').write('\n'.join(L))
