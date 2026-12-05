"""Small serial unit fixtures. No sudo, chown, network, server, Docker or VM.

Run: python3 apps/server/src/coordination/RemoteJobCleanup.owner.test.py
The real TypeScript generator runs in Node's native type-stripping mode; its
isolated Python script runs against private roots. UID/device/race cases replace
only stat metadata for selected fixture inodes, not cleanup decisions.
"""
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

SOURCE = Path(os.environ.get("REMOTE_CLEANUP_TEST_SOURCE", str(Path(__file__).with_name("RemoteJobCleanup.ts")))).resolve()
EMPTY_SHA = hashlib.sha256(b"").hexdigest()
KEY = "a" * 64


class CleanupOwnerTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="cleanup-owner-unit-")).resolve()
        self.home, self.tmp, self.uploads = [self.root / n for n in ("home", "tmp", "uploads")]
        for p in (self.home, self.tmp, self.uploads):
            p.mkdir()
        self.input = dict(jobId="rj-fixture", workdir="project", cacheKey=KEY,
                          controlKeys=dict(exists=False, contentBase64="", sha256=EMPTY_SHA),
                          roots=dict(home=str(self.home), temporary=[str(self.tmp), str(self.uploads)],
                                     uploads=str(self.uploads)))

    def tearDown(self):
        for directory, children, _ in os.walk(self.root):
            os.chmod(directory, 0o700)
            for name in children:
                child = Path(directory) / name
                if not child.is_symlink():
                    child.chmod(0o700)
        shutil.rmtree(self.root)

    def put(self, p, text="DUMMY_ONLY"):
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text)
        return p

    def generate(self, config):
        js = ("import {remoteJobCleanupScript} from " + json.dumps(SOURCE.as_uri()) + ";"
              "import fs from 'node:fs';"
              "process.stdout.write(remoteJobCleanupScript(JSON.parse(fs.readFileSync(0,'utf8'))));")
        return subprocess.run(["node", "--input-type=module", "-e", js], input=json.dumps(config),
                              capture_output=True, text=True, timeout=10)

    def wipe(self, phase="start", foreign=(), devices=(), **overrides):
        generated = self.generate(dict(self.input, phase=phase, **overrides))
        self.assertEqual(generated.returncode, 0, generated.stderr)
        script = generated.stdout
        # stat_result fields: mode, inode, device, nlink, uid, gid, atime, mtime, ctime.
        foreign_ids = [(p.lstat().st_dev, p.lstat().st_ino) for p in foreign]
        device_ids = [(p.lstat().st_dev, p.lstat().st_ino) for p in devices]
        if foreign_ids or device_ids:
            metadata = """
_fixture_foreign=set(map(tuple,FOREIGN_IDS))
_fixture_devices=set(map(tuple,DEVICE_IDS))
def _fixture_metadata(st):
    key=(st.st_dev,st.st_ino)
    values=list(st)
    if key in _fixture_foreign: values[4]=os.getuid()+1
    if key in _fixture_devices: values[2]=st.st_dev+1
    return os.stat_result(values)
def _fixture_wrap(fn):
    def wrapped(*args,**kwargs): return _fixture_metadata(fn(*args,**kwargs))
    return wrapped
os.stat=_fixture_wrap(os.stat)
os.lstat=_fixture_wrap(os.lstat)
os.fstat=_fixture_wrap(os.fstat)
# Python 3.9 pathlib caches accessor functions when imported; route metadata
# through the same wrappers on both the system Python and newer interpreters.
Path.stat=lambda self,*a,**kw: os.stat(self,*a,**kw)
Path.lstat=lambda self,*a,**kw: os.lstat(self,*a,**kw)
""".replace("FOREIGN_IDS", repr(foreign_ids)).replace("DEVICE_IDS", repr(device_ids))
            script = script.replace("def exists(p):", metadata + "\ndef exists(p):", 1)
        reply = subprocess.run(["bash", "-c", script], capture_output=True, text=True,
                               env={"PATH": os.environ["PATH"], "HOME": str(self.home)}, timeout=10)
        if reply.returncode == 0:
            line = next(l for l in reply.stdout.splitlines() if l.startswith("wiped: "))
            return reply, json.loads(line[7:])
        return reply, None

    def test_injected_job_uid_skips_foreign_top_level_temporary_files(self):
        files = [self.put(self.tmp / "system-file"), self.put(self.uploads / "system-file")]
        for p in files:
            p.chmod(0o400)
        modes = [p.stat().st_mode for p in files]
        reply, data = self.wipe(jobUid=os.getuid() + 1)
        self.assertEqual(reply.returncode, 0, reply.stderr)
        self.assertEqual(data["foreignSkipped"], {"temporary-0": 1, "temporary-1": 1})
        self.assertNotIn("system-file", reply.stdout)
        self.assertEqual([p.stat().st_mode for p in files], modes)
        self.assertTrue(all(p.read_text() == "DUMMY_ONLY" for p in files))

    def test_mixed_owner_temporary_tree_retains_foreign_subtree_and_ancestors(self):
        retained = []
        for phase in ("start", "end"):
            with self.subTest(phase=phase):
                parent = self.tmp / phase
                foreign = self.put(parent / "system-dir" / "sentinel").parent
                foreign.chmod(0o500)
                retained.append(foreign)
                sibling = self.put(parent / "owned-scratch")
                mode = foreign.stat().st_mode
                reply, data = self.wipe(phase, foreign=retained)
                self.assertEqual(reply.returncode, 0, reply.stderr)
                self.assertFalse(sibling.exists())
                self.assertEqual((foreign / "sentinel").read_text(), "DUMMY_ONLY")
                self.assertEqual(foreign.stat().st_mode, mode)
                # The earlier phase's retained system subtree is counted again at the next wipe.
                self.assertEqual(data["foreignSkipped"]["temporary-0"], 1 if phase == "start" else 2)

    def test_foreign_file_is_skipped_even_when_owned_parent_is_writable(self):
        parent = self.tmp / "owned"
        foreign = self.put(parent / "foreign-file")
        owned = self.put(parent / "owned-file")
        reply, data = self.wipe(foreign=[foreign])
        self.assertEqual(reply.returncode, 0, reply.stderr)
        self.assertTrue(foreign.exists())
        self.assertFalse(owned.exists())
        self.assertTrue(parent.exists())
        self.assertEqual(data["foreignSkipped"], {"temporary-0": 1})

    def test_unreadable_foreign_directory_is_not_opened_or_chmodded(self):
        foreign = self.put(self.tmp / "system" / "sentinel").parent
        foreign.chmod(0)
        mode = foreign.stat().st_mode
        reply, data = self.wipe(foreign=[foreign])
        self.assertEqual(reply.returncode, 0, reply.stderr)
        self.assertEqual(foreign.stat().st_mode, mode)
        self.assertEqual(data["foreignSkipped"], {"temporary-0": 1})

    def test_foreign_and_owned_symlinks_never_change_outside_data(self):
        outside = self.put(self.root / "outside" / "sentinel")
        mode = outside.parent.stat().st_mode
        foreign = self.tmp / "foreign-link"
        owned = self.tmp / "owned-link"
        foreign.symlink_to(outside.parent, target_is_directory=True)
        owned.symlink_to(outside.parent, target_is_directory=True)
        reply, data = self.wipe(foreign=[foreign])
        self.assertEqual(reply.returncode, 0, reply.stderr)
        self.assertTrue(foreign.is_symlink())
        self.assertFalse(owned.is_symlink())
        self.assertEqual(outside.read_text(), "DUMMY_ONLY")
        self.assertEqual(outside.parent.stat().st_mode, mode)
        self.assertEqual(data["foreignSkipped"]["temporary-0"], 1)

    def test_foreign_current_work_entries_fail_without_deleting_foreign_data(self):
        for relative in ("work/project/foreign",):
            with self.subTest(relative=relative):
                foreign = self.put(self.home / relative)
                owned = self.put(foreign.parent / "owned-sibling")
                reply, _ = self.wipe(foreign=[foreign])
                self.assertNotEqual(reply.returncode, 0)
                self.assertIn("cleanup home entry owner mismatch", reply.stderr)
                self.assertTrue(foreign.exists())
                if relative.startswith("work/"):
                    self.assertTrue(owned.exists()) # Same removal tree is inspected before mutation.
                foreign.unlink()
                owned.unlink(missing_ok=True)

    def test_foreign_home_top_level_file_is_skipped_and_counted(self):
        foreign = self.put(self.home / "image-file")
        foreign.chmod(0o400)
        mode = foreign.stat().st_mode
        owned = self.put(self.home / "job-scratch")
        reply, data = self.wipe(foreign=[foreign])
        self.assertEqual(reply.returncode, 0, reply.stderr)
        self.assertEqual(data["foreignSkipped"], {"home": 1})
        self.assertFalse(owned.exists())
        self.assertEqual(foreign.read_text(), "DUMMY_ONLY")
        self.assertEqual(foreign.stat().st_mode, mode)
        self.assertNotIn("image-file", reply.stdout)
        self.assertNotIn(str(self.home), reply.stdout)

    def test_foreign_nested_home_file_is_counted_once_and_owned_siblings_removed(self):
        foreign = self.put(self.home / "image-state" / "foreign-file")
        foreign.chmod(0o400)
        mode = foreign.stat().st_mode
        for phase in ("start", "end"):
            with self.subTest(phase=phase):
                owned = self.put(foreign.parent / "job-scratch")
                reply, data = self.wipe(phase, foreign=[foreign])
                self.assertEqual(reply.returncode, 0, reply.stderr)
                self.assertEqual(data["foreignSkipped"], {"home": 1})
                self.assertFalse(owned.exists())
                self.assertTrue(foreign.parent.exists())
                self.assertEqual(foreign.read_text(), "DUMMY_ONLY")
                self.assertEqual(foreign.stat().st_mode, mode)
                self.assertNotIn("image-state", reply.stdout)

    def test_foreign_declared_cache_root_and_descendant_fail_without_mutation(self):
        cache = self.home / ".npm/_cacache"
        marker = self.put(cache / "sentinel")
        for foreign in (cache, marker):
            with self.subTest(kind="root" if foreign == cache else "descendant"):
                mode = foreign.stat().st_mode
                reply, _ = self.wipe(foreign=[foreign])
                self.assertNotEqual(reply.returncode, 0)
                self.assertIn("owner mismatch", reply.stderr)
                self.assertEqual(marker.read_text(), "DUMMY_ONLY")
                self.assertEqual(foreign.stat().st_mode, mode)

    def test_foreign_current_upload_is_refused_before_unpack(self):
        uploaded = self.put(self.uploads / "turnless-src-rj-fixture.tgz")
        reply, _ = self.wipe(foreign=[uploaded])
        self.assertNotEqual(reply.returncode, 0)
        self.assertIn("current upload owner or type mismatch", reply.stderr)
        self.assertTrue(uploaded.exists())

    def test_foreign_cache_sources_still_fail_before_save_or_restore(self):
        old_source = self.put(self.home / "work/old/node_modules/pkg/foreign")
        record = dict(version=1, jobId="rj-old", workdir="old", cacheKey=KEY)
        active = self.put(self.home / ".turnless-remote-active.json", json.dumps(record))
        reply, _ = self.wipe("start", foreign=[old_source])
        self.assertNotEqual(reply.returncode, 0)
        self.assertIn("owner mismatch", reply.stderr)
        self.assertTrue(old_source.exists())
        active.unlink()
        saved_source = self.put(self.home / ".cache/turnless-remote/build" / KEY / "node_modules/pkg/foreign")
        (self.home / "work/project").mkdir(parents=True)
        reply, _ = self.wipe("restore", foreign=[saved_source])
        self.assertNotEqual(reply.returncode, 0)
        self.assertIn("owner mismatch", reply.stderr)
        self.assertTrue(saved_source.exists())
        self.assertFalse((self.home / "work/project/node_modules").exists())

    def test_exact_current_uploads_survive_but_old_uploads_are_removed(self):
        current = [self.put(self.uploads / (prefix + "rj-fixture" + suffix)) for prefix, suffix in
                   (("turnless-src-", ".tgz"), ("turnless-run-", ".sh"), ("turnless-prep-", ".sh"))]
        old = self.put(self.uploads / "turnless-src-rj-old.tgz")
        reply, _ = self.wipe()
        self.assertEqual(reply.returncode, 0, reply.stderr)
        self.assertTrue(all(p.exists() for p in current))
        self.assertFalse(old.exists())

    def test_foreign_home_control_records_are_refused_before_reading(self):
        for filename in (".turnless-remote-active.json", ".turnless-remote-process.json"):
            with self.subTest(filename=filename):
                record = self.put(self.home / filename, "MALFORMED_DUMMY_MUST_NOT_BE_READ")
                reply, _ = self.wipe(foreign=[record])
                self.assertNotEqual(reply.returncode, 0)
                self.assertIn("cleanup home entry owner mismatch", reply.stderr)
                self.assertNotIn("JSONDecodeError", reply.stderr)
                self.assertTrue(record.exists())
                record.unlink()

    def test_owned_cross_device_entry_still_fails_closed(self):
        marker = self.put(self.tmp / "mount" / "sentinel")
        reply, _ = self.wipe(devices=[marker.parent])
        self.assertNotEqual(reply.returncode, 0)
        self.assertIn("cleanup crossed device", reply.stderr)
        self.assertTrue(marker.exists())

    def test_owned_readonly_tree_is_removed_without_widening_outside_permissions(self):
        folder = self.put(self.tmp / "owned" / "readonly" / "sentinel").parent
        outside = self.put(self.root / "outside" / "sentinel")
        mode = outside.parent.stat().st_mode
        (folder / "outside").symlink_to(outside.parent, target_is_directory=True)
        folder.chmod(0o500)
        reply, _ = self.wipe()
        self.assertEqual(reply.returncode, 0, reply.stderr)
        self.assertFalse(folder.exists())
        self.assertEqual(outside.read_text(), "DUMMY_ONLY")
        self.assertEqual(outside.parent.stat().st_mode, mode)

    def test_excluded_control_path_and_cache_data_are_preserved(self):
        excluded = self.put(self.home / ".ascii" / "dummy-sentinel")
        cached = self.put(self.home / ".cache/pnpm" / "marker")
        mode = excluded.parent.stat().st_mode
        reply, _ = self.wipe(foreign=[excluded.parent])
        self.assertEqual(reply.returncode, 0, reply.stderr)
        self.assertEqual(excluded.read_text(), "DUMMY_ONLY")
        self.assertEqual(excluded.parent.stat().st_mode, mode)
        self.assertEqual(cached.read_text(), "DUMMY_ONLY")

    def test_owned_profiles_and_unlisted_caches_are_removed(self):
        profile = self.put(self.home / ".config/profile/dummy")
        general_cache = self.put(self.home / ".cache/unlisted/dummy")
        retained = self.put(self.home / ".cache/pnpm/dummy")
        reply, _ = self.wipe()
        self.assertEqual(reply.returncode, 0, reply.stderr)
        self.assertFalse(profile.exists())
        self.assertFalse(general_cache.exists())
        self.assertTrue(retained.exists())

    def test_pinned_dummy_public_keys_keep_inode_and_restore_changed_contents(self):
        key = self.put(self.home / ".ssh/authorized_keys", "PUBLIC_DUMMY_KEY\n")
        pin = dict(exists=True, contentBase64=base64.b64encode(key.read_bytes()).decode(),
                   sha256=hashlib.sha256(key.read_bytes()).hexdigest())
        inode = key.stat().st_ino
        reply, data = self.wipe(controlKeys=pin)
        self.assertEqual(reply.returncode, 0, reply.stderr)
        self.assertEqual(key.stat().st_ino, inode)
        self.assertFalse(data["controlKeysRestored"])
        key.write_text("UNWANTED_DUMMY_APPEND\n")
        reply, data = self.wipe(controlKeys=pin)
        self.assertEqual(reply.returncode, 0, reply.stderr)
        self.assertTrue(data["controlKeysRestored"])
        self.assertEqual(key.read_text(), "PUBLIC_DUMMY_KEY\n")

    def test_late_cleanup_still_refuses_a_successor_job(self):
        record = dict(version=1, jobId="rj-successor", workdir="project", cacheKey=KEY)
        self.put(self.home / ".turnless-remote-active.json", json.dumps(record))
        marker = self.put(self.home / "work/project/new-output")
        reply, _ = self.wipe("end")
        self.assertNotEqual(reply.returncode, 0)
        self.assertIn("successor job owns the workspace", reply.stderr)
        self.assertTrue(marker.exists())

    def test_redirected_temporary_root_still_fails_without_touching_outside(self):
        marker = self.put(self.root / "outside/sentinel")
        self.tmp.rmdir()
        self.tmp.symlink_to(marker.parent, target_is_directory=True)
        reply, _ = self.wipe()
        self.assertNotEqual(reply.returncode, 0)
        self.assertIn("invalid cleanup temporary root", reply.stderr)
        self.assertEqual(marker.read_text(), "DUMMY_ONLY")

    def test_save_restore_and_eviction_keep_declared_caches(self):
        work = self.home / "work/project"
        work.mkdir(parents=True)
        reply, _ = self.wipe("restore")
        self.assertEqual(reply.returncode, 0, reply.stderr)
        self.put(work / "node_modules/pkg/marker")
        self.put(work / "target/debug/marker")
        self.put(work / ".cache/task-laws/toolchain/marker")
        self.put(work / "private-output")
        reply, data = self.wipe("end")
        self.assertEqual(reply.returncode, 0, reply.stderr)
        self.assertEqual(data["cacheSaved"], 3)
        self.assertFalse(work.exists())
        reply, _ = self.wipe("start", jobId="rj-next")
        self.assertEqual(reply.returncode, 0, reply.stderr)
        work.mkdir(parents=True)
        reply, data = self.wipe("restore", jobId="rj-next")
        self.assertEqual(reply.returncode, 0, reply.stderr)
        self.assertEqual(data["cacheRestored"], 3)
        self.assertTrue((work / "node_modules/pkg/marker").exists())
        self.assertFalse((work / "private-output").exists())

    def test_fixture_uid_cannot_override_production_roots(self):
        config = dict(self.input, phase="start", jobUid=os.getuid() + 1)
        del config["roots"]
        result = self.generate(config)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("fixture job UID", result.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
