# ASVS checklist source

- `OWASP_Application_Security_Verification_Standard_5.0.0_en.csv`: the requirement list from OWASP ASVS 5.0.0 (CC BY-SA 4.0, github.com/OWASP/ASVS).
- `evidence.py`: status and evidence for every Level 1 and Level 2 requirement.
- `render.py`: writes `docs/security/ASVS-5.0-L2-CHECKLIST.md`. It fails if a requirement has no entry.

Run from the repository root: `python3 docs/security/asvs-source/render.py docs/security/ASVS-5.0-L2-CHECKLIST.md`
