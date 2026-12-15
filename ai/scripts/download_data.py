"""Downloads PaySim (Kaggle, ealaxi/paysim1) into ai/data/. Needs Kaggle credentials; the CSV is never committed."""

import os
import shutil
import sys

try:
    import kagglehub
except ImportError:
    sys.exit("pip install kagglehub (see requirements-dev.txt), and configure Kaggle credentials first")

dest = os.path.join(os.path.dirname(__file__), "..", "data")
os.makedirs(dest, exist_ok=True)
path = kagglehub.dataset_download("ealaxi/paysim1")
for name in os.listdir(path):
    if name.endswith(".csv"):
        shutil.copy(os.path.join(path, name), dest)
        print("copied", name, "to", dest)
