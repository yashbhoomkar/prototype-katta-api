import re,sys
for f in sys.argv[1:]:
    L=open(f).read().split('\n')
    miss=[]
    for i,l in enumerate(L):
        if re.match(r'^(const|function|async function|let|class)\s+\w+',l) or re.match(r'^(test|describe)\(',l) or re.match(r'^  (const|function|async function)\s+\w+\s*(=\s*(async\s*)?(\(|function)|\()',l):
            # skip requires
            if 'require(' in l and l.startswith('const'): continue
            j=i-1
            while j>=0 and L[j].strip()=='' : break
            if j<0 or not (L[j].strip().startswith('//') or L[j].strip().startswith('#') or L[j].strip().endswith('*/')): miss.append((i+1,l[:90]))
    print(f, len(miss))
    for m in miss[:400]: print('  ',m[0],m[1])
