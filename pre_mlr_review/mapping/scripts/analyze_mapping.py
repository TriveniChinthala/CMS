import json
from pathlib import Path
from collections import Counter
import openpyxl

MAPPING_DIR = Path(__file__).resolve().parents[1]
PRE_MLR_DIR = MAPPING_DIR.parent
wb_path = MAPPING_DIR / "source" / "MLR_CMS_final_changes_v3_CMS_feature_guide.xlsx"
reg_path = PRE_MLR_DIR / "mlr_backend" / "agents" / "checklist_registry.json"

wb = openpyxl.load_workbook(wb_path, data_only=True)
ws = wb['Final 484']

with open(reg_path, 'r', encoding='utf-8') as f:
    reg_data = json.load(f)

reg_items = {it['item_number']: it for it in reg_data['items']}
agents = {a['agent_id']: a for a in reg_data['agents']}

print(f"Registry items count: {len(reg_items)}")
print(f"Registry agents count: {len(agents)}")

# Filter 108 CMS items from workbook
cms_108 = []
for r in range(2, ws.max_row + 1):
    val = ws.cell(row=r, column=6).value
    if val and str(val).strip() == 'CMS':
        item_no = int(ws.cell(row=r, column=1).value)
        cat = str(ws.cell(row=r, column=2).value or '').strip()
        req = str(ws.cell(row=r, column=3).value or '').strip()
        cls = str(ws.cell(row=r, column=5).value or '').strip()
        col_g = str(ws.cell(row=r, column=7).value or '').strip()
        usable = str(ws.cell(row=r, column=8).value or '').strip()
        depends = str(ws.cell(row=r, column=9).value or '').strip()
        feature = str(ws.cell(row=r, column=14).value or '').strip()
        menu = str(ws.cell(row=r, column=15).value or '').strip()
        routes = str(ws.cell(row=r, column=16).value or '').strip()
        code_files = str(ws.cell(row=r, column=17).value or '').strip()
        tables = str(ws.cell(row=r, column=18).value or '').strip()
        how_works = str(ws.cell(row=r, column=19).value or '').strip()
        how_uses = str(ws.cell(row=r, column=20).value or '').strip()
        on_main = str(ws.cell(row=r, column=21).value or '').strip()
        
        cms_108.append({
            'item_no': item_no,
            'category': cat,
            'requirement': req,
            'class': cls,
            'col_g': col_g,
            'usable': usable,
            'depends': depends,
            'feature': feature,
            'menu': menu,
            'routes': routes,
            'code_files': code_files,
            'tables': tables,
            'how_works': how_works,
            'how_uses': how_uses,
            'on_main': on_main
        })

print(f"Total CMS 108 items: {len(cms_108)}")
cat_counts = Counter(it['category'] for it in cms_108)
print("Category distribution:", cat_counts)
print("Class split:", Counter(it['class'] for it in cms_108))

# Check parity with registry items
missing_in_reg = []
for it in cms_108:
    ino = it['item_no']
    if ino not in reg_items:
        missing_in_reg.append(ino)

print(f"Items missing in registry: {missing_in_reg}")

