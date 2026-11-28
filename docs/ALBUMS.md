# NAS 活动相册仓库

相册是普通 Git 仓库的一种展示方式。原图使用 Git LFS，目录和日期索引保存在 `.gitpolar/album.json`。主站仓库列表、仓库页和导航抽屉都有可视化相册入口，仍使用原有飞书登录与团队内部权限。

## 导入

先核对拥有者在同一个飞书应用下的身份。管理员可以将已核实的通讯录用户预先关联到 Gitpolar；此操作不创建本地密码，也不替用户登录。拥有者以后使用本人的飞书账号扫码即可识别为同一成员。导入脚本只接受已经绑定飞书身份的用户 ID。

在 NAS 上，以服务用户运行，加载现有服务环境配置后执行：

```sh
node scripts/import-photo-album.mjs \
  --source '/mnt/hdd1/北极熊活动照片' \
  --name polar-activity-albums \
  --owner-id 3 \
  --title '北极熊活动相册' \
  --python python3
```

`--owner-id` 以实际用户数据库为准，不要照抄其他部署中的编号。需要 Node.js 24、Git、Python 3 和 Pillow；Ubuntu 可安装 `python3-pil`。`--env FILE` 可加载指定环境文件，但运行用户需要有读取权限，部署时应沿用 systemd 的环境与服务身份。

原上传目录保持不变。首次导入会在现有 LFS 机械硬盘上保存独立、不可变的原图对象；内容相同的照片共用同一个 SHA-256 对象。预览缓存位于 `DATA_DIR/album-previews/仓库ID`，可重新生成。导入遇到坏图会明确报错并在提交前停止，成功导入会生成一个 Git 提交。重复运行可以更新索引和照片集合，原来的提交仍可查看。

照片按原目录分组，`相册封面` 子目录用作父相册封面。日期先取原目录中的活动日期，再使用 EXIF 或文件名。区间、月份和只有年份的日期保留其精度；没有日期时标记未知，不用下载或上传时间补拍摄日期。

## 浏览与版本

- `/albums/`：相册仓库列表。
- `/albums/?repo=polar-activity-albums`：进入全部照片，左侧活动目录按年份展开。
- `/albums/?repo=polar-activity-albums&ref=分支名或提交ID`：浏览指定版本。
- 原仓库页保留文件树、分支和 Git Graph；照片路径是 `photos/原有目录/文件名`。

缩略图和大图 URL 固定到当前 Git 提交，切换分支后不会混用另一个版本。索引与原图内容不一致时返回明确错误，重新导入后才展示新图。点开照片可左右切换、使用键盘方向键，并下载原图。

需要复制全部原图时正常 `git clone` 并运行 `git lfs pull`。只需要目录和版本记录时，设置 `GIT_LFS_SKIP_SMUDGE=1` 再克隆，可避免拉取所有原图。

## 接口

以下接口均要求现有 Gitpolar 登录或访问令牌：

- `GET /api/albums`：相册仓库与拥有者、照片数量、年份、封面。
- `GET /api/repos/:name/album?ref=main`：指定提交的相册和照片索引。
- `GET|HEAD /api/repos/:name/album/media?ref=提交ID&id=照片ID&size=thumb|preview|original`：缩略图、大图或原图下载。原图保持原文件格式，派生预览为 JPEG。

## Serpent 筛片与桌面导出

网页工作区默认显示全部照片。左栏按年份列出活动，中间可以切换等高排列和瀑布流，右栏显示所选照片的预览、文件信息、主色、评分和标签。两侧面板可收起，窄屏通过顶栏按钮打开面板。

单击选中，双击或按 Enter 打开大图。用方向键切换大图，按 Esc 返回。Ctrl（macOS 为 Cmd）切换单张选择，Shift 连选。「多选」适合触屏，「…」可以全选当前结果或反选。星级和标签支持批量整理。

### 收藏照片和活动

在照片或活动卡片右下角点 ☆ 即可收藏，再点一次即可取消。活动标题旁、单张照片的检查器和大图中也能点 Star。数字显示收藏该项的团队人数，同一个飞书账号只计一次。左栏「我的 Star」可以切换照片和活动合集。个人收藏即时生效，随账号跨设备保存。团队的 0–5 星评分仍通过整理 PR 审核。

### 团队投稿和审核

1. 成员在 `main` 的工作区中点「投稿」，也可以直接向照片区拖入多张图片。选择已有活动，或填写活动名称和日期，新建活动。支持 JPEG、PNG、WebP、GIF，每次最多 200 张，每张最多 64 MiB。
2. 上传队列显示已就绪张数和传输字节数。暂停后可以关闭投稿框，在同一页面再次点「投稿」继续。已就绪的照片会保留，传输中的照片从头重传。网络短暂中断时会自动重试一次，坏图可单独移除。刷新或离开页面会清除队列。
3. 填好标题后点「提交 PR」。整理现有照片时，在右栏调整评分或增删标签，再点「提交整理 PR」。投稿内容进入独立的 `album-pr/<编号>` 分支。
4. 仓库负责人从左栏「相册投稿」逐张查看预览。整理稿会并列显示前后星级和标签。点击「合并到 main」后，成员可在主相册看到修改。负责人可关闭投稿并说明原因，投稿人可以撤回自己的待审核投稿。

仓库创建者为负责人。飞书团队账号可投稿，包括只读成员。合并以新的双父提交记录两条历史，冲突会保留为待审核。查看旧提交时可以继续浏览该版本的照片和标注。

在活动的右侧检查器点击「导出活动到 Serpent」，下载 ZIP 并解压，在 Serpent 的「导入 Eagle 资源库」中选择 `.library` 文件夹。导出包括当前版本的原图、分类、日期、星级、标签和原路径。

- `PUT /api/repos/:name/album/pulls/uploads?name=文件名` 上传原图，返回上传标识。
- `POST /api/repos/:name/album/pulls` 提交已有上传或批量标注。`GET` 同一路径列出投稿，末尾追加 `/编号` 可查看详情。
- `POST /api/repos/:name/album/pulls/编号/merge` 或 `/close` 提交审核决定，传入已审核的 `expectedHead`。
- `PUT /api/repos/:name/album/selection?ref=分支` 传入 `id, expectedHead, rating, tags`。星级为 0–5，0 表示未打星。分支更新冲突返回 409。整理信息保存在 `.gitpolar/curation/<活动ID>.json`。
- `GET /api/repos/:name/album/serpent?ref=提交ID&activity=活动ID` 下载这个活动的 Eagle 兼容资源库。

范围选择和反选逻辑来自同一版本的 `browse-selection-order.ts`、`selection-modifiers.ts`、`invert-selection.ts`。上游排版源码为 [asset-grid-layout.ts](https://github.com/dolag233/Serpent/blob/b3714d416379ba546abfb5065bf2f447dec43314/src/renderer/asset-grid-layout.ts)，外部库格式对应 [eagle-library.ts](https://github.com/dolag233/Serpent/blob/b3714d416379ba546abfb5065bf2f447dec43314/src/worker/eagle-library.ts)。浏览器本地加载转译后的模块，MIT 许可随模块附在 `albums/vendor/Serpent-LICENSE.txt`。

## 相册 AI

进入相册后，侧栏的「AI 搜图」支持用中文描述画面，按相关度显示最多 60 张照片。「图片文字」按照片中识别出的文字查找。「人物」按照片数量排列相似人脸分组。选中一张照片，展开检查器的「AI 识别」即可查看人物和文字。仓库负责人和管理员可以命名分组、为历史版本建立索引或重试失败的照片。人物名称适用于本仓库。

Gitpolar 用当前提交里的实际 LFS 指针校验清单，按仓库、照片 SHA-256 和模型版本复用结果。默认分支在服务启动、投稿合并和 Git 推送后自动增量识别。直接在 NAS 写入 Git 的导入每五分钟补扫一次。任务保存在 `gitpolar.sqlite`，服务重启会接着处理。备份该库会同时保留人物命名和识别结果。

NAS 可使用 Immich v3.4.2 的独立机器学习容器。使用 Gitpolar 的 Compose 部署时，在项目根目录运行以下命令。模型缓存在 `album-ml-cache` 卷中。

```sh
docker compose -f compose.yaml -f deploy/album-ai.compose.yaml up -d
```

Ubuntu 的原生 Gitpolar 服务可配合 `deploy/ubuntu/gitpolar-album-ml.service` 使用。安装 Podman 和 crun，将缓存目录交给容器用户，然后启动服务。

```sh
sudo install -d -m 0755 -o 65534 -g 65534 /var/cache/gitpolar-immich
sudo podman pull ghcr.io/immich-app/immich-machine-learning@sha256:739405742a79bd7447227c553bb62ed5491aa36acf00bc667af7f9c93b6fae91
sudo install -m 0644 deploy/ubuntu/gitpolar-album-ml.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now gitpolar-album-ml
```

在 Gitpolar 的服务环境文件中设置 `GITPOLAR_IMMICH_URL=http://127.0.0.1:3003`，重启 `gitpolar`。原生部署的推理服务只监听本机回环地址。Compose 使用容器内部网络。初次使用需要下载模型，可预先填充持久缓存。机器学习服务接收已生成的 JPEG 预览图和搜索词，浏览器使用 Gitpolar 现有的登录和权限。

默认模型为 `ViT-B-16-SigLIP2__webli`、`buffalo_s` 和 `PP-OCRv5_mobile`。如更换模型，对应设置 `GITPOLAR_IMMICH_CLIP`、`GITPOLAR_IMMICH_FACE`、`GITPOLAR_IMMICH_OCR`。相同名称更换权重时还需更改 `GITPOLAR_IMMICH_REVISION`，让新索引与旧向量分开。停用只需移除 `GITPOLAR_IMMICH_URL` 后重启 Gitpolar。
