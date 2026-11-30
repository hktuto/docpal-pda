#!/bin/bash
# Backup DB to /home/docpal/pg_backup
# Retention 7days
# Please modify according to the actual DB environment.
#==================== DB Info =================
CONTAINER_NAME="warehouse-prod-db-1"
DB_USER="warehouse"
DB_NAME="warehouse_backend"
BACKUP_DIR="/home/docpal/pg_backup"
RETENTION_DAYS=7
#==============================================

mkdir -p "${BACKUP_DIR}"
BACKUP_FILE="${BACKUP_DIR}/$(date +%Y%m%d_%H%M%S)_${DB_NAME}.sql.gz"
LOG_FILE="${BACKUP_DIR}/backup.log"

echo "[$(date '+%Y-%m-%d %H:%M:%S')] 开始备份数据库：${DB_NAME}" >> "${LOG_FILE}"

docker exec -t "${CONTAINER_NAME}" pg_dump -U "${DB_USER}" -d "${DB_NAME}" | gzip > "${BACKUP_FILE}"

if [ $? -eq 0 ]; then
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] ✅ 备份成功，文件：${BACKUP_FILE}" >> "${LOG_FILE}"
else
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] ❌ 备份失败" >> "${LOG_FILE}"
    rm -f "${BACKUP_FILE}"
fi

# 清理过期备份
find "${BACKUP_DIR}" -name "*_${DB_NAME}.sql.gz" -type f -mtime +"${RETENTION_DAYS}" -delete
echo "[$(date '+%Y-%m-%d %H:%M:%S')] 清理 ${RETENTION_DAYS} 天前备份完成" >> "${LOG_FILE}"
