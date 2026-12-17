#!/usr/bin/env bash
set -euo pipefail
[[ $(id -u) == 0 ]] || { echo 'Run with sudo.' >&2; exit 1; }
service_user="${GITPOLAR_SERVICE_USER:-polarserver}"
service_group=$(id -gn "$service_user")
for disk in /mnt/hdd1 /mnt/hdd2; do
  mountpoint -q "$disk" || { echo "Disk is not mounted: $disk" >&2; exit 1; }
  options=$(findmnt -n -M "$disk" -o OPTIONS)
  [[ ",$options," == *,rw,* ]] || { echo "Disk is not writable: $disk" >&2; exit 1; }
done
install -d -m 0750 -o "$service_user" -g "$service_group" /var/lib/gitpolar /var/lib/gitpolar/tmp /var/log/gitpolar
mkdir -p /mnt/hdd1/gitpolar /mnt/hdd1/gitpolar/workspaces /mnt/hdd2/gitpolar/backups
chown "$service_user:$service_group" /mnt/hdd1/gitpolar /mnt/hdd1/gitpolar/workspaces /mnt/hdd2/gitpolar/backups 2>/dev/null || true
chmod 0750 /mnt/hdd1/gitpolar /mnt/hdd1/gitpolar/workspaces 2>/dev/null || true
cp --preserve=mode,ownership,timestamps --backup=numbered /etc/fstab /etc/fstab.gitpolar-storage.bak
# 所有顺序读写目录均存放在机械硬盘 /mnt/hdd1/gitpolar；SSD /var/lib/gitpolar 仅保留 SQLite 随机库、临时 Git 索引与飞书鉴权状态。
sequential_dirs=(repositories lfs procurement album-previews office-preview firmware avatars exams homework dev-issues collab-docs)
for category in "${sequential_dirs[@]}"; do
  source="/mnt/hdd1/gitpolar/$category"
  target="/var/lib/gitpolar/$category"
  mkdir -p "$source" "$target"
  chown "$service_user:$service_group" "$source" 2>/dev/null || true
  chmod 0750 "$source" 2>/dev/null || true
  if ! mountpoint -q "$target"; then
    if [[ -n $(find "$target" -mindepth 1 -maxdepth 1 -print -quit) ]]; then
      for unit in gitpolar.service gitpolar-album-ml.service; do
        if systemctl is-active --quiet "$unit"; then
          echo "Stop $unit before migrating non-empty SSD directory: $target" >&2
          exit 1
        fi
      done
      echo "Migrating sequential files from SSD $target to HDD $source..."
      src_files=$(find "$target" -type f | wc -l)
      cp -rn --preserve=timestamps "$target"/. "$source"/
      dst_files=$(find "$source" -type f | wc -l)
      if (( dst_files < src_files )); then
        echo "File count mismatch after copying $target ($src_files) -> $source ($dst_files)" >&2
        exit 1
      fi
      backup="/var/lib/gitpolar/.ssd-migrated-${category}-$(date +%Y%m%d%H%M%S)"
      mv "$target" "$backup"
      install -d -m 0750 -o "$service_user" -g "$service_group" "$target"
      echo "Preserved SSD rollback copy at $backup"
    fi
    mount --bind "$source" "$target"
  fi
  if ! awk -v t="$target" '$1 !~ /^#/ && $2 == t { found=1 } END { exit !found }' /etc/fstab; then
    printf '%s %s none bind,nofail,x-systemd.requires-mounts-for=/mnt/hdd1 0 0\n' "$source" "$target" >> /etc/fstab
  fi
  probe="$target/.gitpolar-write-probe-$$"
  runuser -u "$service_user" -- bash -c 'touch "$1" && rm -f "$1"' _ "$probe"
done
systemctl daemon-reload
for category in "${sequential_dirs[@]}"; do
  findmnt --mountpoint "/var/lib/gitpolar/$category"
done
