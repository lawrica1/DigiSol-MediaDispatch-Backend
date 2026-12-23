import csv, sys, collections, datetime
exec(open('docs/security/asvs-source/evidence.py').read())
rows=[r for r in csv.DictReader(open('docs/security/asvs-source/OWASP_Application_Security_Verification_Standard_5.0.0_en.csv')) if r['L'] in ('1','2')]
missing=[r['req_id'] for r in rows if r['req_id'] not in E]
extra=[k for k in E if k not in {r['req_id'] for r in rows}]
assert not missing, missing
assert not extra, extra
cnt=collections.Counter(E[r['req_id']][0] for r in rows)
out=[]
w=out.append
w('# OWASP ASVS 5.0 Level 2 checklist\n')
w('DigiSol MediaDispatch, version 0.x (pre-release). Assessed 13 December 2026 against OWASP ASVS 5.0.0, all Level 1 and Level 2 requirements.\n')
w('Status meanings:\n')
w('- **Met**: the control is in the code or configuration delivered here, with the evidence named.')
w('- **Partly met**: part of the control is in place; the gap and the plan are stated.')
w('- **Production step**: the control is set up when the production host is prepared (runbook R1); the files for it are delivered.')
w('- **Not applicable**: the feature the requirement covers does not exist in MediaDispatch.\n')
w('## Summary\n')
w('| Status | Requirements |'); w('|---|---:|')
for k in (M,P,OPS,NA): w(f'| {k} | {cnt[k]} |')
w(f'| **Total** | **{len(rows)}** |\n')
gaps=[r for r in rows if E[r['req_id']][0] in (P,OPS)]
w('## Open items\n')
w('| Requirement | Status | What remains |'); w('|---|---|---|')
for r in gaps: w(f"| {r['req_id']} | {E[r['req_id']][0]} | {E[r['req_id']][1]} |")
w('')
ch=None; sec=None
for r in rows:
    if r['chapter_id']!=ch:
        ch=r['chapter_id']; w(f"\n## {ch} {r['chapter_name']}\n")
    if r['section_id']!=sec:
        sec=r['section_id']; w(f"\n### {sec} {r['section_name']}\n"); w('| Req | L | Requirement | Status | Evidence |'); w('|---|---|---|---|---|')
    st,ev=E[r['req_id']]
    d=r['req_description'].replace('|','\\|').replace('\n',' ')
    w(f"| {r['req_id']} | {r['L']} | {d} | {st} | {ev.replace('|','\\|')} |")
open(sys.argv[1],'w').write('\n'.join(out)+'\n')
print(cnt, len(rows))
