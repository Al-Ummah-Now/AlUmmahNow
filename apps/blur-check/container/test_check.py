"""The rules of the check, with stand-in models. Run: python test_check.py"""
import unittest
from unittest import mock

import numpy as np

import check as c


class Fake:
    """One person who walks to the right; `p` says what the look at each asked picture answers."""

    def __init__(self, p=lambda i: 1.0, nobody=0.0, sure=0.9, people=True):
        self.p, self.nobody, self.sure, self.there, self.asked, self.seen = p, nobody, sure, people, 0, 0

    def people(self, frame):
        self.seen += 1
        x = 10 + self.seen
        b = np.array([[x, 10, x + 40, 90]], float) if self.there else np.zeros((0, 4))
        return b, np.array([self.sure] * len(b))

    def women(self, pictures):
        out = [self.p(self.asked + i) for i in range(len(pictures))]
        self.asked += len(pictures)
        return np.array(out), np.full(len(pictures), self.nobody)


def scene(seconds, seed=0, contrast=1.0):
    f = np.random.default_rng(seed).integers(0, 255, (6, 12, 3), np.uint8).repeat(20, 0).repeat(20, 1)
    return [(f * contrast).astype(np.uint8)] * int(seconds * 25)


class Check(unittest.TestCase):
    def test_follows_one_person_and_asks_about_twice_a_second(self):
        m = Fake()
        t = c.check(scene(6), 25, m)
        self.assertEqual(len(t), 1)
        self.assertTrue(t[0]["blur"].all())
        self.assertEqual(t[0]["n"][-1], 149, "the last picture is looked at too")
        self.assertLessEqual(m.asked, 12)

    def test_a_man_is_not_blurred_and_a_thing_is_nobody(self):
        self.assertFalse(c.check(scene(3), 25, Fake(lambda i: 0.0))[0]["blur"].any())
        self.assertFalse(c.check(scene(3), 25, Fake(nobody=0.9))[0]["blur"].any())

    def test_a_cut_starts_again(self):
        t = c.check(scene(2, 1) + scene(2, 2), 25, Fake())
        self.assertEqual([(k["n"][0], k["n"][-1]) for k in t], [(0, 49), (50, 99)], "the pictures on both sides of the cut are looked at")

    def test_a_dark_picture_is_still_the_same_scene(self):
        for contrast in (0.3, 0.1, 0.0):
            self.assertEqual(len(c.check(scene(3, contrast=contrast), 25, Fake())), 1, contrast)

    def test_a_moving_camera_is_still_the_same_scene(self):
        f = np.random.default_rng(3).integers(0, 255, (6, 30, 3), np.uint8).repeat(20, 0).repeat(20, 1)
        self.assertEqual(len(c.check([f[:, i : i + 240] for i in range(0, 100)], 25, Fake())), 1)

    def test_one_doubtful_look_does_not_open_a_gap(self):
        # Sure at both ends, not in between: gaps up to two seconds stay blurred
        k = dict(n=list(range(0, 500, 5)), at=list(range(0, 500, 10)), nobody=[0.0])
        k["p"] = [0.0 if 150 <= a < 230 else 1.0 for a in k["at"]]
        self.assertTrue(c.blurred(k, 25).all())
        with mock.patch.object(c, "GAP", 0):
            self.assertFalse(c.blurred(k, 25).all(), "it is the gap rule that closes it")
        k["p"] = [0.0 if 100 <= a < 400 else 1.0 for a in k["at"]]
        self.assertFalse(c.blurred(k, 25).all())

    def test_starts_from_a_weak_find_and_survives_nothing(self):
        self.assertEqual(len(c.check(scene(1), 25, Fake(sure=0.31))), 1)
        self.assertEqual(c.check(scene(1), 25, Fake(sure=0.29)), [])
        self.assertEqual(c.check(scene(1), 25, Fake(people=False)), [])
        self.assertEqual(c.check([], 25, Fake()), [])

    def test_an_unreadable_file_is_an_error_not_an_empty_answer(self):
        with self.assertRaises(ValueError):
            c.pictures("/nowhere.mp4")


if __name__ == "__main__":
    unittest.main()
