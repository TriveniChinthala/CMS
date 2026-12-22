import json
import openpyxl
import csv
from pathlib import Path

wb = openpyxl.load_workbook('docs/MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx', data_only=True)
ws = wb['Final 484']

with open('pre_mlr_review/mlr_backend/agents/checklist_registry.json', 'r', encoding='utf-8') as f:
    reg = json.load(f)

reg_map = {item['item_number']: item for item in reg['items']}
agent_map = {a['agent_id']: a for a in reg['agents']}

with open('docs/cms_item_mapping.csv', 'r', encoding='utf-8') as f:
    csv_reader = csv.DictReader(f)
    csv_map = {int(row['item_number']): row for row in csv_reader}

discussion_items = {
    74: 'Overloaded disclaimer_text: Brand guidelines has single disclaimer_text field used for generic disclaimer; item 74 needs specific PI availability disclaimer.',
    219: 'Overloaded disclaimer_text: Brand guidelines has single disclaimer_text field; item 219 needs Consult physician statement.',
    221: 'Overloaded disclaimer_text: Brand guidelines has single disclaimer_text field; item 221 needs Do not change medication warning.',
    436: 'Overloaded disclaimer_text: Brand guidelines has single disclaimer_text field; item 436 needs Black box disclaimer.',
    207: 'Channel availability for drafts: Draft materials do not yet have publishing channels linked; briefs.audience must be used as fallback.',
    290: 'Page count in specs JSON: page_count is not a database column; must be parsed from briefs.specs jsonb or layout analysis.',
    390: 'EUR country code: EMA checks expect EU/EEA regional scope; CMS target_country is ISO alpha-3 (DEU, FRA, etc.). Configuration mapping required.',
    443: 'EUR country code: EMA checks expect EU/EEA regional scope; CMS target_country is ISO alpha-3.',
    445: 'EUR country code: EMA checks expect EU/EEA regional scope; CMS target_country is ISO alpha-3.',
    473: 'Class D record-only: Item 473 tracks re-review trigger audit log; no direct material check performed by Pre-MLR agent.'
}

rows_16 = []
for r in range(2, ws.max_row + 1):
    val = ws.cell(row=r, column=6).value
    if val and str(val).strip() == 'CMS':
        ino = int(ws.cell(row=r, column=1).value)
        cat = str(ws.cell(row=r, column=2).value or '').strip()
        req = str(ws.cell(row=r, column=3).value or '').strip()
        cls = str(ws.cell(row=r, column=5).value or '').strip()
        feat = str(ws.cell(row=r, column=14).value or '').replace('\n', ' ').strip()
        screen = str(ws.cell(row=r, column=15).value or '').replace('\n', ' ').strip()
        routes = str(ws.cell(row=r, column=16).value or '').replace('\n', ' ').strip()
        tables = str(ws.cell(row=r, column=18).value or '').replace('\n', ' ').strip()
        how_uses = str(ws.cell(row=r, column=20).value or '').replace('\n', ' ').strip()
        
        reg_item = reg_map[ino]
        aid = reg_item['agent_id']
        atheme = agent_map[aid].get('theme', aid)
        
        csv_row = csv_map.get(ino, {})
        payload_path = csv_row.get('payload_path', '')
        pre_mlr_act = csv_row.get('pre_mlr_action', how_uses)
        dep = csv_row.get('dependency', '')
        prov = csv_row.get('providers', '')
        
        # Mapping Type
        if ino in discussion_items:
            mtype = 'Requires Discussion'
            missing_info = discussion_items[ino]
        elif cls == 'C':
            mtype = 'Exact Match'
            missing_info = 'None (Active record required in CMS)'
        else: # Class A or B
            mtype = 'Partial Match'
            missing_info = 'Requires Material Layout / Vision Extraction' if cls == 'B' else 'Requires CMS Pre-Publish Validator Result'
            
        approach = f'Class {cls}: {pre_mlr_act}'
        remarks = f'Provider: {prov}; Validated in Stage 1'
        
        rows_16.append({
            'cms_id': ino,
            'category': cat,
            'requirement': req,
            'feature': feat,
            'screen': screen,
            'req_info': how_uses,
            'db_table': tables,
            'api_endpoint': routes,
            'premlr_id': ino,
            'premlr_agent': f'{aid} ({atheme})',
            'mapping_type': mtype,
            'payload_path': payload_path,
            'missing_info': missing_info,
            'dependency': dep,
            'approach': approach,
            'remarks': remarks
        })

print(f'Successfully built {len(rows_16)} rows.')
with open('scripts/mapping_16_cols.json', 'w', encoding='utf-8') as f:
    json.dump(rows_16, f, indent=2)

print('Saved to scripts/mapping_16_cols.json')

