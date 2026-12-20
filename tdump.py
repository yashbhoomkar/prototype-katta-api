import re,sys
f=sys.argv[1]; maxl=int(sys.argv[2]) if len(sys.argv)>2 else 7
L=open(f).read().split('\n')
for i,l in enumerate(L):
    if re.match(r'^(test|describe)\(',l) or re.match(r'^  (test|it)\(',l):
        p=L[i-1].strip() if i else ''
        if p.startswith('//'): continue
        if i+1<len(L) and L[i+1].strip().startswith('//'): continue
        print(f'[{i+1}]',l[:230])
        for k in range(1,maxl):
            if i+k<len(L) and not L[i+k].startswith('})'): print('     ',L[i+k][:170])
