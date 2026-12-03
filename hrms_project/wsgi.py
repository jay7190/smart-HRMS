import os
import sys
from pathlib import Path
from django.core.wsgi import get_wsgi_application

BASE_DIR = Path(__file__).resolve().parent.parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'hrms_project.settings')

application = get_wsgi_application()
app = application

# Ensure database schema (e.g. SystemConfig, AuditLog) is up-to-date on serverless cold starts
if os.environ.get('VERCEL') or os.environ.get('RENDER'):
    try:
        from django.core.management import call_command
        call_command('migrate', verbosity=0, interactive=False)
    except Exception as e:
        print(f"[Smart HRMS WSGI Migrate Note]: {e}", file=sys.stderr)
