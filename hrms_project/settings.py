import os
from pathlib import Path
import socket
import sys

# Install pymysql as MySQLdb to support Django's MySQL engine
try:
    import pymysql
    pymysql.install_as_MySQLdb()
except ImportError:
    pass

# Monkeypatch to support older MariaDB/MySQL in XAMPP (e.g., MariaDB 10.4.x)
from django.db.backends.base.base import BaseDatabaseWrapper
BaseDatabaseWrapper.check_database_version_supported = lambda self: None

from django.db.backends.mysql.features import DatabaseFeatures
DatabaseFeatures.can_return_columns_from_insert = False
DatabaseFeatures.can_return_rows_from_bulk_insert = False

# Build paths inside the project like this: BASE_DIR / 'subdir'.
BASE_DIR = Path(__file__).resolve().parent.parent

# Security settings
SECRET_KEY = os.environ.get('SECRET_KEY', 'django-insecure-smart-hrms-secret-key-for-local-development')
IS_PROD = bool(os.environ.get('RENDER') or os.environ.get('VERCEL'))
DEBUG = os.environ.get('DEBUG', 'False' if IS_PROD else 'True').lower() == 'true'
ALLOWED_HOSTS = [h.strip() for h in os.environ.get('ALLOWED_HOSTS', '127.0.0.1,localhost' if not IS_PROD else '*').split(',') if h.strip()]
CSRF_TRUSTED_ORIGINS = [
    'https://*.vercel.app',
    'https://*.onrender.com',
    'http://127.0.0.1',
    'http://127.0.0.1:8000',
    'http://localhost',
    'http://localhost:8000',
]
SESSION_COOKIE_HTTPONLY = True
SESSION_COOKIE_SAMESITE = 'Lax'
CSRF_COOKIE_SAMESITE = 'Lax'
X_FRAME_OPTIONS = 'DENY'
SECURE_CONTENT_TYPE_NOSNIFF = True

# Application definition
INSTALLED_APPS = [
    'django.contrib.admin',
    'django.contrib.auth',
    'django.contrib.contenttypes',
    'django.contrib.sessions',
    'django.contrib.messages',
    'django.contrib.staticfiles',
    'hrms',
]

try:
    import whitenoise
    HAS_WHITENOISE = True
except ImportError:
    HAS_WHITENOISE = False

MIDDLEWARE = [
    'django.middleware.security.SecurityMiddleware',
]
if HAS_WHITENOISE:
    MIDDLEWARE.append('whitenoise.middleware.WhiteNoiseMiddleware')

MIDDLEWARE.extend([
    'django.contrib.sessions.middleware.SessionMiddleware',
    'django.middleware.common.CommonMiddleware',
    'django.middleware.csrf.CsrfViewMiddleware',
    'django.contrib.auth.middleware.AuthenticationMiddleware',
    'django.contrib.messages.middleware.MessageMiddleware',
    'django.middleware.clickjacking.XFrameOptionsMiddleware',
])

ROOT_URLCONF = 'hrms_project.urls'

TEMPLATES = [
    {
        'BACKEND': 'django.template.backends.django.DjangoTemplates',
        'DIRS': [BASE_DIR / 'templates'],
        'APP_DIRS': True,
        'OPTIONS': {
            'context_processors': [
                'django.template.context_processors.debug',
                'django.template.context_processors.request',
                'django.contrib.auth.context_processors.auth',
                'django.contrib.messages.context_processors.messages',
            ],
        },
    },
]

WSGI_APPLICATION = 'hrms_project.wsgi.application'

# Database Configuration (MySQL XAMPP with SQLite Fallback)
def setup_mysql_database(host='127.0.0.1', port=3306):
    # When deploying on Vercel or cloud environments without local MySQL, skip probing localhost
    if os.environ.get('VERCEL'):
        return False
    try:
        # Check port connectivity quickly first
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.settimeout(0.5)
        s.connect((host, port))
        s.close()
        
        # Connect to MySQL server via pymysql to boot DB
        import pymysql
        conn = pymysql.connect(
            host=host,
            port=port,
            user='root',
            password='',
            connect_timeout=1
        )
        cursor = conn.cursor()
        cursor.execute("CREATE DATABASE IF NOT EXISTS smart_hrms CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci;")
        cursor.close()
        conn.close()
        return True
    except Exception as e:
        # Print to stderr during startup config loading so stdout is not corrupted for JSON parsers / Vercel CLI
        print(f"[Smart HRMS DB Status] MySQL is offline or refused connection. Error: {e}", file=sys.stderr)
        print("[Smart HRMS DB Status] Falling back to SQLite database...", file=sys.stderr)
        return False

# Initialize database
try:
    import dj_database_url
    HAS_DJ_DATABASE_URL = True
except ImportError:
    HAS_DJ_DATABASE_URL = False

DATABASE_URL = os.environ.get('DATABASE_URL')
if DATABASE_URL and HAS_DJ_DATABASE_URL:
    DATABASES = {
        'default': dj_database_url.config(default=DATABASE_URL, conn_max_age=600)
    }
else:
    USE_MYSQL = setup_mysql_database()

    if USE_MYSQL:
        DATABASES = {
            'default': {
                'ENGINE': 'django.db.backends.mysql',
                'NAME': 'smart_hrms',
                'USER': 'root',
                'PASSWORD': '',
                'HOST': '127.0.0.1',
                'PORT': '3306',
            }
        }
    else:
        sqlite_path = BASE_DIR / 'db.sqlite3'
        if os.environ.get('VERCEL'):
            # In Vercel serverless functions, the root filesystem is read-only.
            # Copy db.sqlite3 to writable temp directory so SQLite has write/lock access.
            import shutil
            import tempfile
            tmp_dir = Path(tempfile.gettempdir())
            tmp_db = tmp_dir / 'db.sqlite3'
            if sqlite_path.exists():
                needs_copy = not tmp_db.exists()
                if not needs_copy:
                    try:
                        needs_copy = sqlite_path.stat().st_mtime > tmp_db.stat().st_mtime or sqlite_path.stat().st_size != tmp_db.stat().st_size
                    except OSError:
                        needs_copy = True
                if needs_copy:
                    try:
                        shutil.copyfile(sqlite_path, tmp_db)
                    except Exception as e:
                        print(f"Error copying db.sqlite3 to {tmp_db}: {e}", file=sys.stderr)
            if tmp_db.exists():
                sqlite_path = tmp_db

        DATABASES = {
            'default': {
                'ENGINE': 'django.db.backends.sqlite3',
                'NAME': sqlite_path,
            }
        }

# Use signed-cookie sessions on Vercel when no external DATABASE_URL is configured
# so user login sessions persist across serverless function instances.
if os.environ.get('VERCEL') and not DATABASE_URL:
    SESSION_ENGINE = 'django.contrib.sessions.backends.signed_cookies'

# Password validation
AUTH_PASSWORD_VALIDATORS = [
    {
        'NAME': 'django.contrib.auth.password_validation.UserAttributeSimilarityValidator',
    },
    {
        'NAME': 'django.contrib.auth.password_validation.MinimumLengthValidator',
    },
    {
        'NAME': 'django.contrib.auth.password_validation.CommonPasswordValidator',
    },
    {
        'NAME': 'django.contrib.auth.password_validation.NumericPasswordValidator',
    },
]

# Internationalization
LANGUAGE_CODE = 'en-us'
TIME_ZONE = os.environ.get('TIME_ZONE', 'Asia/Kolkata')
USE_I18N = True
USE_TZ = True

# Static files (CSS, JavaScript, Images)
STATIC_URL = '/static/'
STATICFILES_DIRS = [
    BASE_DIR / 'static',
]
STATIC_ROOT = BASE_DIR / 'staticfiles'
if HAS_WHITENOISE:
    STATICFILES_STORAGE = 'whitenoise.storage.CompressedStaticFilesStorage'

# Default primary key field type
DEFAULT_AUTO_FIELD = 'django.db.models.BigAutoField'

# Email Configuration for Lead Inquiry Notifications
EMAIL_HOST_USER = os.environ.get('EMAIL_HOST_USER', '')
EMAIL_HOST_PASSWORD = os.environ.get('EMAIL_HOST_PASSWORD', '')
EMAIL_HOST = os.environ.get('EMAIL_HOST', 'smtp.gmail.com')
EMAIL_PORT = int(os.environ.get('EMAIL_PORT', 587))
EMAIL_USE_TLS = os.environ.get('EMAIL_USE_TLS', 'True').lower() in ['true', '1', 'yes']

if EMAIL_HOST_USER and EMAIL_HOST_PASSWORD:
    EMAIL_BACKEND = 'django.core.mail.backends.smtp.EmailBackend'
else:
    EMAIL_BACKEND = os.environ.get('EMAIL_BACKEND', 'django.core.mail.backends.console.EmailBackend')

DEFAULT_FROM_EMAIL = os.environ.get('DEFAULT_FROM_EMAIL', EMAIL_HOST_USER or 'Smart HRMS Leads <noreply@smarthrms.com>')
LEAD_NOTIFICATION_EMAIL = 'jayfaldu275@gmail.com'

