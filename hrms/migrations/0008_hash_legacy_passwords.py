from django.contrib.auth.hashers import identify_hasher, make_password
from django.db import migrations


def hash_legacy_employee_passwords(apps, schema_editor):
    Employee = apps.get_model('hrms', 'Employee')
    for emp in Employee.objects.all():
        pwd = emp.password
        if not pwd:
            emp.password = make_password(emp.employee_id)
            emp.save(update_fields=['password'])
            continue
        try:
            identify_hasher(pwd)
        except ValueError:
            emp.password = make_password(pwd)
            emp.save(update_fields=['password'])


class Migration(migrations.Migration):

    dependencies = [
        ('hrms', '0007_auditlog'),
    ]

    operations = [
        migrations.RunPython(hash_legacy_employee_passwords, migrations.RunPython.noop),
    ]
